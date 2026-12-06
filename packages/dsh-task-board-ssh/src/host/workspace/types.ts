/**
 * The package adds only an untracked-file note to the frozen strategy preparation;
 * the narrowed result remains assignable to the frozen interface.
 */
import type {
  SshWorkspacePreparation,
  SshWorkspaceRun,
  SshWorkspaceStrategy,
} from '../../core/workspace.ts'

export interface SshWorkspacePreparationNote extends SshWorkspacePreparation {
  /**
   * Absent means unmeasured; zero means counted with none left behind.
   */
  untrackedFiles?: number
}

export interface SshWorkspaceStrategyWithNote extends SshWorkspaceStrategy {
  prepare(run: SshWorkspaceRun): Promise<SshWorkspacePreparationNote>
}
