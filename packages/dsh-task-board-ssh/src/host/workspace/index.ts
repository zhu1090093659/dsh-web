/**
 * The factory selects git strategy from the target source, keeping prepare and collect
 * on one repository authority.
 */
import type { SshWorkspaceTarget } from '../../core/target.ts'
import { GitUrlWorkspaceStrategy, GitWorkspaceSourceStrategy } from './git.ts'
import { InPlaceWorkspaceStrategy } from './in-place.ts'
import type { SshWorkspaceStrategyWithNote } from './types.ts'

export function createSshWorkspaceStrategy(target: SshWorkspaceTarget): SshWorkspaceStrategyWithNote {
  if (target.kind === 'in-place') return new InPlaceWorkspaceStrategy(target.path)
  return target.source.kind === 'url'
    ? new GitUrlWorkspaceStrategy(target.source)
    : new GitWorkspaceSourceStrategy(target.source)
}

export type { SshWorkspacePreparationNote, SshWorkspaceStrategyWithNote } from './types.ts'
export { SshWorkspaceError } from './errors.ts'
