import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shellEnsureDir } from '../../core/shell.ts'
import type { SshGitSource } from '../../core/target.ts'
import type { SshWorkspaceCollection, SshWorkspaceRun } from '../../core/workspace.ts'
import { SshWorkspaceError, boundedLine } from './errors.ts'
import { gitWorkspaceLayout, type GitWorkspaceLayout } from './layout.ts'
import { countUntrackedFiles, createWorkspaceBundle, fetchRunBranch } from './local-git.ts'
import {
  addWorktreeCommand,
  attachWorktreeCommand,
  branchProbeCommand,
  bundleResultCommand,
  countRunCommitsCommand,
  fetchBundleCommand,
  fetchUrlCommand,
  pinBaseCommand,
  prepareCacheCommand,
  preparedProbeCommand,
  pushBranchCommand,
  remoteStartRef,
  removeWorktreeCommand,
} from './remote-git.ts'
import {
  downloadFromHost,
  execRemote,
  execRemoteChecked,
  probeRemote,
  redactGitUrl,
  removeRemoteFile,
  uploadToHost,
} from './remote.ts'
import type { SshWorkspacePreparationNote, SshWorkspaceStrategyWithNote } from './types.ts'

type UrlSource = Extract<SshGitSource, { kind: 'url' }>

type WorkspaceSource = Extract<SshGitSource, { kind: 'workspace' }>

const SCRATCH_PREFIX = 'dsh-task-board-ssh-'

/**
 * Serializes operations per host and bare cache to avoid shared ref and worktree races.
 */
const cacheQueues = new Map<string, Promise<unknown>>()

async function withCacheLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = cacheQueues.get(key) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(fn)
  const tail = run.then(() => {}, () => {})
  cacheQueues.set(key, tail)
  try {
    return await run
  } finally {
    if (cacheQueues.get(key) === tail) cacheQueues.delete(key)
  }
}

/**
 * Shared cache and worktree state; subclasses provide only source and publication.
 */
abstract class GitWorkspaceStrategyBase implements SshWorkspaceStrategyWithNote {
  readonly kind = 'git' as const

  private readonly sourceIdentity: string

  protected constructor(sourceIdentity: string) {
    this.sourceIdentity = sourceIdentity
  }

  /**
   * Effective run whose worktree and branch this operation owns.
   */
  private layoutFor(run: SshWorkspaceRun): GitWorkspaceLayout {
    const effectiveRunId = run.reuseWorktreeRunId ?? run.runId
    return gitWorkspaceLayout({ ...run, runId: effectiveRunId }, this.sourceIdentity)
  }

  async prepare(run: SshWorkspaceRun): Promise<SshWorkspacePreparationNote> {
    const layout = this.layoutFor(run)
    const note = await this.sourceNote(run)
    const lockKey = `${run.host}:${layout.cacheDir}`
    return await withCacheLock(lockKey, async () => {
      if (await probeRemote(run, preparedProbeCommand(layout))) return { cwd: layout.worktreeDir, ...note }
      await execRemoteChecked(run, prepareCacheCommand(layout), 'preparing the repository cache')
      if (await probeRemote(run, branchProbeCommand(layout))) {
        // Reattach a surviving branch instead of resetting it because its commits are the run's work.
        await execRemoteChecked(run, attachWorktreeCommand(layout), `re-attaching the worktree of ${layout.branch}`)
      } else {
        const start = await this.seed(run, layout)
        await execRemoteChecked(run, addWorktreeCommand(layout, start), `creating the worktree of ${layout.branch}`)
      }
      return { cwd: layout.worktreeDir, ...note }
    })
  }

  async collect(run: SshWorkspaceRun): Promise<SshWorkspaceCollection> {
    const layout = this.layoutFor(run)
    if (!(await probeRemote(run, branchProbeCommand(layout)))) {
      throw new SshWorkspaceError(`this run has no prepared git workspace on ${run.host}: ${layout.branch}`)
    }
    if ((await this.countRunCommits(run, layout)) === 0) return {}
    await this.publish(run, layout)
    return { branch: layout.branch }
  }

  async cleanup(run: SshWorkspaceRun): Promise<void> {
    const layout = this.layoutFor(run)
    const lockKey = `${run.host}:${layout.cacheDir}`
    await withCacheLock(lockKey, async () => {
      try {
        await execRemote(run, removeWorktreeCommand(layout))
      } catch {
      }
    })
  }

  protected abstract seed(run: SshWorkspaceRun, layout: GitWorkspaceLayout): Promise<string>

  protected abstract publish(run: SshWorkspaceRun, layout: GitWorkspaceLayout): Promise<void>

  protected async sourceNote(_run: SshWorkspaceRun): Promise<{ untrackedFiles?: number }> {
    return {}
  }

  private async countRunCommits(run: SshWorkspaceRun, layout: GitWorkspaceLayout): Promise<number> {
    const what = `reading the commits of ${layout.branch}`
    const result = await execRemoteChecked(run, countRunCommitsCommand(layout), what)
    const text = result.stdout.trim()
    if (!/^\d+$/.test(text)) {
      throw new SshWorkspaceError(`${what} returned no count: ${boundedLine(result.stdout) ?? 'empty output'}`)
    }
    return Number(text)
  }
}

export class GitUrlWorkspaceStrategy extends GitWorkspaceStrategyBase {
  private readonly source: UrlSource

  constructor(source: UrlSource) {
    super(`url:${source.url}`)
    this.source = source
  }

  protected async seed(run: SshWorkspaceRun, layout: GitWorkspaceLayout): Promise<string> {
    const startRef = remoteStartRef(this.source)
    const displayUrl = redactGitUrl(this.source.url)
    await execRemoteChecked(run, fetchUrlCommand(layout, this.source.url), `fetching ${displayUrl}`)
    await execRemoteChecked(run, pinBaseCommand(layout, startRef), `pinning the base of ${layout.branch}`)
    // Branch from the immutable per-run base ref so a concurrent fetch cannot skew base..branch.
    return layout.baseRef
  }

  protected async publish(run: SshWorkspaceRun, layout: GitWorkspaceLayout): Promise<void> {
    const displayUrl = redactGitUrl(this.source.url)
    const what = `pushing ${layout.branch} to ${displayUrl}`
    await execRemoteChecked(run, pushBranchCommand(layout, this.source.url), what)
  }
}

export class GitWorkspaceSourceStrategy extends GitWorkspaceStrategyBase {
  private readonly source: WorkspaceSource

  constructor(source: WorkspaceSource) {
    super(`workspace:${source.workspaceId}`)
    this.source = source
  }

  protected async sourceNote(run: SshWorkspaceRun): Promise<{ untrackedFiles: number }> {
    return { untrackedFiles: await countUntrackedFiles(this.requireRepository(run), run.signal) }
  }

  protected async seed(run: SshWorkspaceRun, layout: GitWorkspaceLayout): Promise<string> {
    const repository = this.requireRepository(run)
    const scratch = await mkdtemp(join(tmpdir(), `${SCRATCH_PREFIX}${layout.runId}-`))
    try {
      const bundlePath = join(scratch, 'workspace.bundle')
      const snapshot = await createWorkspaceBundle({ repository, bundlePath, signal: run.signal })
      const remoteBundle = `${layout.bundlesDir}/${layout.runId}.bundle`
      await execRemoteChecked(run, shellEnsureDir(layout.bundlesDir), 'creating the bundle directory')
      await uploadToHost(run, bundlePath, remoteBundle)
      try {
        await execRemoteChecked(run, fetchBundleCommand(layout, remoteBundle), 'sending the workspace bundle')
        await execRemoteChecked(run, pinBaseCommand(layout, snapshot.base), `pinning the base of ${layout.branch}`)
      } finally {
        await removeRemoteFile(run, remoteBundle)
      }
      return snapshot.base
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }

  protected async publish(run: SshWorkspaceRun, layout: GitWorkspaceLayout): Promise<void> {
    const repository = this.requireRepository(run)
    const remoteBundle = `${layout.bundlesDir}/${layout.runId}-result.bundle`
    const scratch = await mkdtemp(join(tmpdir(), `${SCRATCH_PREFIX}${layout.runId}-`))
    try {
      const bundlePath = join(scratch, 'result.bundle')
      await execRemoteChecked(run, bundleResultCommand(layout, remoteBundle), `bundling ${layout.branch}`)
      try {
        await downloadFromHost(run, remoteBundle, bundlePath)
        await fetchRunBranch({ repository, bundlePath, branchRef: layout.branchRef, signal: run.signal })
      } finally {
        await removeRemoteFile(run, remoteBundle)
      }
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }

  private requireRepository(run: SshWorkspaceRun): string {
    const repository = run.localRepository
    if (repository === undefined || repository === '') {
      throw new SshWorkspaceError(
        `the workspace repository of ${this.source.workspaceId} was not resolved for this run`,
      )
    }
    return repository
  }
}
