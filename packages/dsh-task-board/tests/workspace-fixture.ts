// Every deployment injects a workspace registry, so launch fixtures must model that resolution path.
import type { TaskBoardWorkspaceRegistry } from '../src/host-runner.ts'

export function fixtureWorkspaces(
  ids: readonly string[] = ['workspace-fixture'],
  options: { archive?: readonly string[] } = {},
): TaskBoardWorkspaceRegistry {
  return {
    list: () => ids.map((id, index) => ({
      id,
      updatedAt: new Date(Date.UTC(2026, 8, 30) - index * 60_000).toISOString(),
      sessionIds: [],
    })),
    ...(options.archive === undefined ? {} : { archivedSessionIds: options.archive }),
  } as unknown as TaskBoardWorkspaceRegistry
}
