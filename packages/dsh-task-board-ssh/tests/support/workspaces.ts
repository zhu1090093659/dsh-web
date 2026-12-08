import type { SshWorkspaceStrategyResolver } from '../../src/host/workspace-seam.ts'
import type { SshWorkspaceRun } from '../../src/core/workspace.ts'

export interface WorkspaceRecorder {
  prepared: string[]
  collected: string[]
  cleaned: string[]
  runs: SshWorkspaceRun[]
}

export interface FakeWorkspaces {
  resolver: SshWorkspaceStrategyResolver
  recorder: WorkspaceRecorder
}

export interface FakeWorkspaceOptions {
  cwd: string
  branch?: string
  prepareError?: Error
  collectError?: Error
  /**
   * Awaited inside prepare to make race tests deterministic.
   */
  onPrepare?: (run: SshWorkspaceRun) => Promise<void>
  /**
   * Awaited inside collect to make race tests deterministic.
   */
  onCollect?: (run: SshWorkspaceRun) => Promise<void>
  untrackedFiles?: number
}

interface FakeStrategy {
  readonly kind: 'in-place'
  prepare(run: SshWorkspaceRun): Promise<{ cwd: string; untrackedFiles?: number }>
  collect(run: SshWorkspaceRun): Promise<{ branch?: string }>
  cleanup(run: SshWorkspaceRun): Promise<void>
}

export function fakeWorkspaces(options: FakeWorkspaceOptions): FakeWorkspaces {
  const recorder: WorkspaceRecorder = { prepared: [], collected: [], cleaned: [], runs: [] }
  const strategy: FakeStrategy = {
    kind: 'in-place',
    async prepare(run) {
      recorder.prepared.push(run.runId)
      recorder.runs.push(run)
      if (options.onPrepare !== undefined) await options.onPrepare(run)
      if (options.prepareError !== undefined) throw options.prepareError
      return options.untrackedFiles === undefined
        ? { cwd: options.cwd }
        : { cwd: options.cwd, untrackedFiles: options.untrackedFiles }
    },
    async collect(run) {
      recorder.collected.push(run.runId)
      if (options.onCollect !== undefined) await options.onCollect(run)
      if (options.collectError !== undefined) throw options.collectError
      return options.branch === undefined ? {} : { branch: options.branch }
    },
    async cleanup(run) {
      recorder.cleaned.push(run.runId)
    },
  }
  return { resolver: () => strategy, recorder }
}
