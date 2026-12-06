/**
 * The pinned directory is never created: a missing path fails the run instead of
 * turning a typo into an empty workspace.
 */
import type { SshWorkspaceCollection, SshWorkspaceRun } from '../../core/workspace.ts'
import { SshWorkspaceError } from './errors.ts'
import { directoryProbeCommand } from './remote-git.ts'
import { probeRemote } from './remote.ts'
import type { SshWorkspacePreparationNote, SshWorkspaceStrategyWithNote } from './types.ts'

export class InPlaceWorkspaceStrategy implements SshWorkspaceStrategyWithNote {
  readonly kind = 'in-place' as const

  private readonly path: string

  constructor(path: string) {
    if (!path.startsWith('/')) {
      throw new SshWorkspaceError(`the pinned remote directory must be an absolute path: ${path}`)
    }
    this.path = path
  }

  async prepare(run: SshWorkspaceRun): Promise<SshWorkspacePreparationNote> {
    if (!(await probeRemote(run, directoryProbeCommand(this.path)))) {
      throw new SshWorkspaceError(
        `the pinned remote directory does not exist and an in-place workspace never creates it: ${this.path}`,
      )
    }
    return { cwd: this.path }
  }

  async collect(): Promise<SshWorkspaceCollection> {
    return {}
  }
}
