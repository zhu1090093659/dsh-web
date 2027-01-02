
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-workspace'
import { canonicalSessionId } from './session-files.ts'

interface RegistrySeam {
  unarchiveSession?(sessionId: string): Promise<void>
  deleteSession?(sessionId: string, options?: { precondition?: () => Promise<boolean> | boolean }): Promise<readonly string[]>
  canDeleteSessions?: boolean
  archivedSessionIds: readonly string[]
  list(): WorkspaceEntityLike[]
}

export interface NativeDeleteSeam {
  readonly canDeleteSessions: boolean
  deleteSession(sessionId: string, options?: { precondition?: () => Promise<boolean> | boolean }): Promise<readonly string[]>
}

export function nativeDeleteSeam(registry: unknown): NativeDeleteSeam | undefined {
  const seam = registry as RegistrySeam | undefined
  if (typeof seam?.deleteSession !== 'function' || typeof seam?.canDeleteSessions !== 'boolean') return undefined
  return {
    canDeleteSessions: seam.canDeleteSessions,
    deleteSession: (sessionId, options) => seam.deleteSession!(sessionId, options),
  }
}

export function canDeleteSessionsOf(registry: unknown, persistence: unknown): boolean | undefined {
  const native = nativeDeleteSeam(registry)
  if (native !== undefined) return native.canDeleteSessions
  const cap = (persistence as { capabilities?: () => { delete?: unknown } } | undefined)?.capabilities
  if (typeof cap !== 'function') return undefined
  try {
    const value = cap.call(persistence)?.delete
    return typeof value === 'boolean' ? value : undefined
  } catch {
    return undefined
  }
}

interface WorkspaceEntityLike {
  id: string
  path: string
  title: string
  sessionIds: readonly string[]
  mutate?(fn: (record: WorkspaceRecordLike) => WorkspaceRecordLike): Promise<void>
}

export interface WorkspaceRecordLike {
  path: string
  title: string
  sessionIds: string[]
  createdAt: string
  updatedAt: string
}

export function unarchiveSeamAvailable(registry: unknown): boolean {
  const seam = registry as RegistrySeam
  return typeof seam?.unarchiveSession === 'function'
}

export async function unarchiveSessions(registry: unknown, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  const seam = registry as RegistrySeam
  if (!unarchiveSeamAvailable(seam)) {
    throw new Error('workspace registry does not expose unarchiveSession')
  }
  for (const id of ids) await seam.unarchiveSession?.(id)
}

export async function archiveSession(ctx: Context, id: string): Promise<void> {
  const registry = ctx.workspaceRegistry as unknown as {
    archiveSession?(sessionId: string): Promise<void>
  }
  if (typeof registry?.archiveSession !== 'function') {
    throw new Error('workspace registry does not expose archiveSession')
  }
  await registry.archiveSession(id)
}

export async function removeFromWorkspaceRows(registry: unknown, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return []
  const seam = registry as RegistrySeam
  const drop = new Set(ids.map(canonicalSessionId))
  const matches = (id: string): boolean => drop.has(canonicalSessionId(id))
  const touched: string[] = []
  let entities: WorkspaceEntityLike[]
  try {
    entities = seam.list()
  } catch {
    return []
  }
  for (const entity of entities) {
    if (typeof entity.mutate !== 'function') continue
    let changed = false
    await entity.mutate((record) => {
      const sessionIds = record.sessionIds.filter((id) => !matches(id))
      if (sessionIds.length === record.sessionIds.length) return record
      changed = true
      return { ...record, sessionIds }
    })
    if (changed) touched.push(entity.id)
  }
  return touched
}
