/** Probe structurally so deployments without a workspace registry still mount and pin nothing. */
import type { WorkspaceRegistryFace } from './service.ts'

const WORKSPACE_REGISTRY_SERVICE = 'workspaceRegistry'

/** Require only `list()` so an unrelated service cannot masquerade as the registry. */
export function probeWorkspaceRegistry(ctx: { get(name: string): unknown }): WorkspaceRegistryFace | undefined {
  let service: unknown
  try {
    service = ctx.get(WORKSPACE_REGISTRY_SERVICE)
  } catch {
    return undefined
  }
  if (typeof service !== 'object' || service === null) return undefined
  if (typeof (service as { list?: unknown }).list !== 'function') return undefined
  return service as WorkspaceRegistryFace
}
