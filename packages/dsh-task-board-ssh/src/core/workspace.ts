/**
 * Workspace strategies only prepare and collect directories; policy and failure
 * recording stay with the engine, and preparation fails before an agent starts.
 */
import type { DshSshService } from './contract.ts'
import type { SshGitSource, SshWorkspaceKind } from './target.ts'

export interface SshWorkspaceRun {
  /**
   * Run id and git worktree branch suffix.
   */
  runId: string
  host: string
  stateDir: string
  ssh: DshSshService
  source?: SshGitSource
  localRepository?: string
  /**
   * Reuse the earlier worktree so commits stay in place and cwd-scoped sessions can resume.
   */
  reuseWorktreeRunId?: string
  /**
   * Aborts workspace transfers and remote commands.
   */
  signal?: AbortSignal
}

export interface SshWorkspacePreparation {
  cwd: string
}

export interface SshWorkspaceCollection {
  branch?: string
}

export interface SshWorkspaceStrategy {
  readonly kind: SshWorkspaceKind
  prepare(run: SshWorkspaceRun): Promise<SshWorkspacePreparation>
  collect(run: SshWorkspaceRun): Promise<SshWorkspaceCollection>
  /**
   * Optional cleanup runs when a card is deleted.
   */
  cleanup?(run: SshWorkspaceRun): Promise<void>
}
