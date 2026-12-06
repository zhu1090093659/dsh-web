
export interface WorkspaceCandidate {
  readonly id: string
  readonly updatedAt: string
  readonly sessionIds: readonly string[]
}

export function workspaceOwningSession(
  items: readonly WorkspaceCandidate[],
  sessionId: string,
): string | undefined {
  return items.find(item => item.sessionIds.includes(sessionId))?.id
}

export function mostRecentWorkspaceId(items: readonly WorkspaceCandidate[]): string | undefined {
  let best: WorkspaceCandidate | undefined
  let bestAt = Number.NEGATIVE_INFINITY
  for (const item of items) {
    const at = Date.parse(item.updatedAt)
    if (!Number.isFinite(at) || at <= bestAt) continue
    best = item
    bestAt = at
  }
  return best?.id ?? items[0]?.id
}

export const MISSING_WORKSPACE_REASON = 'this card pins no workspace; choose a workspace on the card before running'

export function isMissingWorkspaceReason(reason: string): boolean {
  return reason === MISSING_WORKSPACE_REASON
}
