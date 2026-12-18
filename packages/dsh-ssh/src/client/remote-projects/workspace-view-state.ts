/**
 * Reads the official Workspaces list viewing preferences (grouping, ordering,
 * archived filter) from the shell's persisted store so remote sessions follow
 * the same view as local sessions.
 */

export type RemoteSidebarGroupBy = 'workspace' | 'workspace-tree' | 'flat'
export type RemoteSidebarOrderBy = 'manual' | 'updated'
export type RemoteSidebarArchivedFilter = 'default' | 'show' | 'only'

export interface RemoteSidebarViewState {
  readonly groupBy: RemoteSidebarGroupBy
  readonly orderBy: RemoteSidebarOrderBy
  readonly archivedFilter: RemoteSidebarArchivedFilter
}

export const SIDEBAR_VIEW_STORAGE_KEY = 'dsh.workspace.view.v5'
export const DEFAULT_SIDEBAR_VIEW_STATE: RemoteSidebarViewState = {
  groupBy: 'workspace',
  orderBy: 'updated',
  archivedFilter: 'default',
}

function pickGroupBy(value: unknown): RemoteSidebarGroupBy {
  return value === 'workspace' || value === 'workspace-tree' || value === 'flat' ? value : 'workspace'
}

function pickOrderBy(value: unknown): RemoteSidebarOrderBy {
  return value === 'manual' || value === 'updated' ? value : 'updated'
}

function pickArchivedFilter(value: unknown): RemoteSidebarArchivedFilter {
  return value === 'default' || value === 'show' || value === 'only' ? value : 'default'
}

export function readRemoteSidebarViewState(): RemoteSidebarViewState {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_SIDEBAR_VIEW_STATE
    const raw = localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY)
    if (raw === null) return DEFAULT_SIDEBAR_VIEW_STATE
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') return DEFAULT_SIDEBAR_VIEW_STATE
    const record = parsed as Record<string, unknown>
    return {
      groupBy: pickGroupBy(record.groupBy),
      orderBy: pickOrderBy(record.orderBy),
      archivedFilter: pickArchivedFilter(record.archivedFilter),
    }
  } catch {
    return DEFAULT_SIDEBAR_VIEW_STATE
  }
}

function sameViewState(a: RemoteSidebarViewState, b: RemoteSidebarViewState): boolean {
  return a.groupBy === b.groupBy && a.orderBy === b.orderBy && a.archivedFilter === b.archivedFilter
}

export class RemoteSidebarViewStore {
  private state: RemoteSidebarViewState = readRemoteSidebarViewState()
  private readonly listeners = new Set<() => void>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): RemoteSidebarViewState => this.state

  refresh(): boolean {
    const next = readRemoteSidebarViewState()
    if (sameViewState(this.state, next)) return false
    this.state = next
    for (const listener of [...this.listeners]) listener()
    return true
  }
}