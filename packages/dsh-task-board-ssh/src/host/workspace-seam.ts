/**
 * The engine sees only the frozen workspace interface through this resolver; a
 * deployment without strategies still mounts and fails git runs diagnostically.
 */
import type { ServiceLookupSeat } from '../core/contract.ts'
import type { SshWorkspaceTarget } from '../core/target.ts'
import type { SshWorkspacePreparation, SshWorkspaceStrategy } from '../core/workspace.ts'

/**
 * The full target selects a strategy because git URL and bundled-workspace sources
 * share one kind; resolution happens once when a run is prepared.
 */
export type SshWorkspaceStrategyResolver = (target: SshWorkspaceTarget) => SshWorkspaceStrategy | undefined

export const WORKSPACE_REGISTRY_SERVICE = 'workspaceRegistry'

export interface WorkspaceRegistrySeat {
  list(): ReadonlyArray<{ id: string; path?: string; defaultEnvironmentId?: string }>
  environments?: { mainDirectory?(id: string): string }
}

export function resolveWorkspaceRegistry(ctx: ServiceLookupSeat): WorkspaceRegistrySeat | undefined {
  try {
    const face = ctx.get(WORKSPACE_REGISTRY_SERVICE) as { list?: unknown } | undefined
    if (face === undefined || typeof face.list !== 'function') return undefined
    return face as WorkspaceRegistrySeat
  } catch {
    return undefined
  }
}

/**
 * A missing registry, workspace or unreadable path returns undefined so the strategy
 * reports its own unresolved-repository refusal.
 */
export function readWorkspaceDirectory(registry: WorkspaceRegistrySeat | undefined, workspaceId: string): string | undefined {
  if (registry === undefined || workspaceId === '') return undefined
  try {
    const workspace = registry.list().find(entry => entry.id === workspaceId)
    if (workspace === undefined) return undefined
    if (typeof workspace.path === 'string' && workspace.path !== '') return workspace.path
    const envId = workspace.defaultEnvironmentId
    const mainDirectory = registry.environments?.mainDirectory
    if (typeof envId !== 'string' || envId === '' || typeof mainDirectory !== 'function') return undefined
    const resolved = mainDirectory.call(registry.environments, envId)
    return typeof resolved === 'string' && resolved !== '' ? resolved : undefined
  } catch {
    return undefined
  }
}

/**
 * Bundles omit untracked files; an absent note means the strategy did not measure
 * them, while zero means it counted none.
 */
export function readUntrackedFiles(prepared: SshWorkspacePreparation): number | undefined {
  const value = (prepared as { untrackedFiles?: unknown }).untrackedFiles
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined
}

/**
 * The outcome text is the only free-text channel for this workspace detail.
 */
export function untrackedNote(files: number | undefined): string {
  if (files === undefined || files <= 0) return ''
  return files === 1
    ? '1 untracked local file was not sent: a bundle carries commits, not the untracked working tree.'
    : `${String(files)} untracked local files were not sent: a bundle carries commits, not the untracked working tree.`
}
