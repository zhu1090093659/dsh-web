
export type OpStatus = 'ok' | 'skipped' | 'failed'

export type OpReason =
  | 'running'
  | 'attached'
  | 'current'
  | 'in-flight'
  | 'not-found'
  | 'already-archived'
  | 'not-archived'
  | 'pinned'
  | 'family-protected'
  | 'unreadable'
  | 'missing-seam'
  | 'busy'
  | 'error'

export interface OpResult {
  readonly id: string
  readonly status: OpStatus
  readonly reason?: OpReason
  readonly detail?: string
}

export interface RunStats {
  readonly at: number
  readonly total: number
  readonly ok: number
  readonly skipped: number
  readonly failed: number
  readonly entries: readonly OpResult[]
}

export type ArchiveIssueCode = 'no-title' | 'no-archive-time' | 'unreadable' | 'no-data'

export interface ArchiveSessionRow {
  readonly id: string
  readonly title?: string
  readonly createdAt?: number
  readonly cwd?: string
  readonly workspaceIds: readonly string[]
  readonly archived: boolean
  readonly archivedAt?: number
  /**
   * Where {@link archivedAt} came from; present only together with it.
   * `observed` marks a backfilled entry: the session was already archived when
   * this plugin first saw it, so the time is the observation moment, not the
   * real archive moment.
   */
  readonly archivedAtSource?: 'manual' | 'auto' | 'observed'
  readonly lastActivityAt?: number
  readonly lastActivityReliable: boolean
  readonly sizeBytes?: number
  readonly running: boolean
  /**
   * Host-side protection fact the browser half cannot observe on its own:
   * `attached` (the running harness process holds the session open) or
   * `in-flight` (a mutating operation currently owns it). Absent when the host
   * protects the row for no reason of its own, and absent on an older host that
   * does not report these facts at all — the browser half then degrades to what
   * it can observe itself (`running`, the current session).
   */
  readonly hostProtectedReason?: 'attached' | 'in-flight'
  readonly blank: boolean
  readonly origin?: 'subagent'
  readonly parentId?: string
  readonly childIds: readonly string[]
  readonly childCount: number
  readonly issues: readonly ArchiveIssueCode[]
}

export interface WorkspaceView {
  readonly id: string
  readonly title: string
  readonly path: string
  readonly sessionIds: readonly string[]
}

export interface InventoryView {
  readonly generatedAt: number
  readonly rows: readonly ArchiveSessionRow[]
  readonly workspaces: readonly WorkspaceView[]
  readonly archivedSessionIds: readonly string[]
  readonly canDeleteSessions?: boolean
  readonly auto: AutoStateView
}

export interface AutoStateView {
  readonly lastArchiveRun?: RunStats
  readonly lastDeleteRun?: RunStats
  readonly nextCheckAt?: number
  readonly cycleRunning: boolean
}

export interface AutoPreviewView {
  readonly archiveCandidates: readonly { id: string; lastActivityAt: number }[]
  readonly deleteCandidates: readonly { id: string; archivedAt: number; sizeBytes?: number }[]
  readonly deleteBytes: number
}

export interface DeletePlanView {
  readonly direct: readonly string[]
  readonly descendants: readonly string[]
  readonly skipped: readonly OpResult[]
  readonly targets: readonly string[]
  readonly totalBytes: number
}

export interface BatchRequestBody {
  readonly ids: readonly string[]
  readonly currentSessionId?: string
  /**
   * Client-computed expected delete total (direct + descendants). When the
   * host plan disagrees the route answers 409 with the host plan so the UI
   * can re-confirm.
   */
  readonly expectedTotal?: number
}

export interface BatchResponse {
  readonly results: readonly OpResult[]
  readonly freedBytes: number
}

export interface AutoRunBody {
  readonly kind: 'archive' | 'delete'
  readonly currentSessionId?: string
}

export interface SessionPreviewView {
  readonly id: string
  readonly title?: string
  readonly createdAt?: number
  readonly cwd?: string
  readonly sizeBytes?: number
  readonly messageCount: number
  readonly excerpt: readonly { role: string; text: string }[]
}

export interface PlanMismatchBody {
  readonly error: 'plan-mismatch'
  readonly plan: DeletePlanView
}
