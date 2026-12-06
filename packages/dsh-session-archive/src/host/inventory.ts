
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ArchiveIssueCode, ArchiveSessionRow, WorkspaceView } from '../core/types.ts'
import type { LedgerDocument, LedgerSource } from './ledger.ts'
import { canonicalSessionId, indexSessionDirs, type SessionDirIndex } from './session-files.ts'

export interface SessionFeedFace {
  list(request: unknown, signal: AbortSignal): Promise<{
    items?: readonly {
      sessionId?: string
      updatedAt?: number
      running?: boolean
      blank?: boolean
      parentSessionId?: string
      origin?: string
      cwd?: string
    }[]
  }>
}

export interface WorkspaceRegistryFace {
  list(): readonly { id: string; path: string; title: string; sessionIds: readonly string[] }[]
  archivedSessionIds: readonly string[]
}

export interface InventorySources {
  feed: SessionFeedFace | undefined
  registry: WorkspaceRegistryFace | undefined
  dshHome: string
  ledger: LedgerDocument
  projcacheFiles?: Map<string, ProjcacheFileEntry | null>
  dirIndex?: SessionDirIndex
  projcacheIndex?: ProjcacheIndex
  hostProtectedReason?: ReadonlyMap<string, 'attached' | 'in-flight'>
}

export interface ProjcacheFileEntry {
  title?: string
  createdAt?: number
  cwd?: string
}

export interface ProjcacheIndex {
  sessions: Record<string, {
    identity?: { createdAt?: number; cwd?: string }
    rows?: { title?: { val?: unknown }; goal?: { val?: unknown } }
  }>
}

export function readProjcacheIndex(dshHome: string): ProjcacheIndex {
  const path = join(dshHome, 'storages', 'session_projcache.json')
  if (!existsSync(path)) return { sessions: {} }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { tables?: { sessions?: ProjcacheIndex['sessions'] } }
    return { sessions: parsed.tables?.sessions ?? {} }
  } catch {
    return { sessions: {} }
  }
}

function titleFromProjcache(entry: NonNullable<ProjcacheIndex['sessions'][string]>): string | undefined {
  const val = entry.rows?.title?.val
  return typeof val === 'string' && val !== '' ? val : undefined
}

interface ProjcacheRecordShape {
  identity?: { createdAt?: unknown; cwd?: unknown }
  rows?: { title?: { val?: unknown } }
}

/**
 * The file names one session's per-session projection cache may carry. The
 * harness names the file from the id form it is holding, so a session's cache
 * lives under the canonical `session-<id>` spelling or the bare one. The
 * canonical spelling is tried first: it is what every archive id already is,
 * so a cache written under it costs exactly one read. `scrubProjcache` deletes
 * under both spellings for the same reason.
 */
function projcacheSpellings(id: string): readonly string[] {
  const canonical = canonicalSessionId(id)
  const bare = canonical.startsWith('session-') ? canonical.slice('session-'.length) : canonical
  return bare === canonical ? [canonical] : [canonical, bare]
}

async function readProjcacheEntry(path: string): Promise<ProjcacheFileEntry | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { record?: ProjcacheRecordShape } & ProjcacheRecordShape
    const record: ProjcacheRecordShape = parsed.record ?? parsed
    const title = typeof record.rows?.title?.val === 'string' && record.rows.title.val !== '' ? record.rows.title.val : undefined
    const createdAt = typeof record.identity?.createdAt === 'number' ? record.identity.createdAt : undefined
    const cwd = typeof record.identity?.cwd === 'string' && record.identity.cwd !== '' ? record.identity.cwd : undefined
    if (title === undefined && createdAt === undefined && cwd === undefined) return undefined
    return {
      ...(title !== undefined ? { title } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
    }
  } catch {
    return undefined
  }
}

export async function readProjcacheFile(dshHome: string, id: string, cache?: InventorySources['projcacheFiles']): Promise<ProjcacheFileEntry | undefined> {
  if (cache !== undefined && cache.has(id)) {
    return cache.get(id) ?? undefined
  }
  const dir = join(dshHome, 'storages', 'session_projcache', 'sessions')
  let entry: ProjcacheFileEntry | undefined
  for (const spelling of projcacheSpellings(id)) {
    entry = await readProjcacheEntry(join(dir, `${spelling}.json`))
    if (entry !== undefined) break
  }
  if (cache !== undefined) cache.set(id, entry ?? null)
  return entry
}

export interface BuiltInventory {
  rows: ArchiveSessionRow[]
  workspaces: WorkspaceView[]
  archivedSessionIds: string[]
  dirIndex: SessionDirIndex
  nativeIds: Record<string, string>
}

export function ledgerEntryFor(ledger: LedgerDocument, canonicalId: string, nativeId?: string): { archivedAt: number; source: LedgerSource } | undefined {
  return ledger.entries[canonicalId] ?? (nativeId !== undefined && nativeId !== canonicalId ? ledger.entries[nativeId] : undefined)
}

export async function buildInventory(sources: InventorySources, signal: AbortSignal): Promise<BuiltInventory> {
  interface Draft {
    id: string
    title?: string
    createdAt?: number
    cwd?: string
    lastActivityAt?: number
    lastActivityReliable: boolean
    running: boolean
    blank: boolean
    origin?: 'subagent'
    parentId?: string
    fromFeed: boolean
    hasDir: boolean
  }
  const drafts = new Map<string, Draft>()
  const nativeIds: Record<string, string> = {}
  const add = (id: string): Draft => {
    let draft = drafts.get(id)
    if (draft === undefined) {
      draft = {
        id,
        lastActivityReliable: false,
        running: false,
        blank: false,
        fromFeed: false,
        hasDir: false,
      }
      drafts.set(id, draft)
    }
    return draft
  }

  if (sources.feed !== undefined) {
    try {
      const response = await sources.feed.list({}, signal)
      for (const item of response.items ?? []) {
        if (typeof item.sessionId !== 'string' || item.sessionId === '') continue
        const id = canonicalSessionId(item.sessionId)
        if (id !== item.sessionId && nativeIds[id] === undefined) nativeIds[id] = item.sessionId
        const draft = add(id)
        draft.fromFeed = true
        draft.running = item.running === true
        draft.blank = item.blank === true
        if (typeof item.updatedAt === 'number') {
          draft.lastActivityAt = item.updatedAt
          draft.lastActivityReliable = true
        }
        if (typeof item.cwd === 'string' && item.cwd !== '') draft.cwd = item.cwd
        if (typeof item.parentSessionId === 'string' && item.parentSessionId !== '') draft.parentId = canonicalSessionId(item.parentSessionId)
        if (item.origin === 'subagent') draft.origin = 'subagent'
      }
    } catch (error) {
      if (signal.aborted) throw error
    }
  }

  const dirIndex = sources.dirIndex ?? indexSessionDirs(join(sources.dshHome, 'sessions'))
  for (const id of dirIndex.byId.keys()) add(id).hasDir = true

  const projcache = sources.projcacheIndex ?? readProjcacheIndex(sources.dshHome)
  for (const [id, entry] of Object.entries(projcache.sessions)) {
    const draft = drafts.get(id)
    if (draft === undefined) continue
    if (draft.title === undefined) draft.title = titleFromProjcache(entry)
    if (draft.createdAt === undefined && typeof entry.identity?.createdAt === 'number') draft.createdAt = entry.identity.createdAt
    if (draft.cwd === undefined && typeof entry.identity?.cwd === 'string' && entry.identity.cwd !== '') draft.cwd = entry.identity.cwd
  }

  const workspaces: WorkspaceView[] = []
  const workspaceOf = new Map<string, string[]>()
  if (sources.registry !== undefined) {
    try {
      for (const entity of sources.registry.list()) {
        workspaces.push({ id: entity.id, title: entity.title, path: entity.path, sessionIds: [...entity.sessionIds].map(canonicalSessionId) })
        for (const sessionId of entity.sessionIds) {
          const list = workspaceOf.get(canonicalSessionId(sessionId))
          if (list === undefined) workspaceOf.set(canonicalSessionId(sessionId), [entity.id])
          else if (!list.includes(entity.id)) list.push(entity.id)
        }
      }
    } catch {
    }
  }
  let archivedSessionIds: string[] = []
  if (sources.registry !== undefined) {
    try {
      archivedSessionIds = [...sources.registry.archivedSessionIds]
    } catch {
      archivedSessionIds = []
    }
  }
  const archivedSet = new Set(archivedSessionIds.map((id) => {
    const canonical = canonicalSessionId(id)
    if (canonical !== id && nativeIds[canonical] === undefined) nativeIds[canonical] = id
    return canonical
  }))
  for (const id of archivedSet) {
    if (!drafts.has(id)) add(id)
  }

  for (const draft of drafts.values()) {
    if (draft.title !== undefined && draft.createdAt !== undefined && draft.cwd !== undefined) continue
    if (signal.aborted) throw new Error('inventory aborted')
    const entry = await readProjcacheFile(sources.dshHome, draft.id, sources.projcacheFiles)
    if (entry === undefined) continue
    if (draft.title === undefined && entry.title !== undefined) draft.title = entry.title
    if (draft.createdAt === undefined && entry.createdAt !== undefined) draft.createdAt = entry.createdAt
    if (draft.cwd === undefined && entry.cwd !== undefined) draft.cwd = entry.cwd
  }

  const childIds = new Map<string, string[]>()
  for (const draft of drafts.values()) {
    if (draft.parentId === undefined) continue
    const list = childIds.get(draft.parentId)
    if (list === undefined) childIds.set(draft.parentId, [draft.id])
    else list.push(draft.id)
  }

  const rows: ArchiveSessionRow[] = []
  for (const draft of drafts.values()) {
    const issues: ArchiveIssueCode[] = []
    if (draft.title === undefined) issues.push('no-title')
    const archived = archivedSet.has(draft.id)
    const ledgerEntry = archived ? ledgerEntryFor(sources.ledger, draft.id, nativeIds[draft.id]) : undefined
    const archivedAt = ledgerEntry?.archivedAt
    const archivedAtSource = ledgerEntry?.source
    if (archived && archivedAt === undefined) issues.push('no-archive-time')
    if (draft.fromFeed === false) issues.push('unreadable')
    if (draft.fromFeed === false && draft.hasDir === false) issues.push('no-data')
    const childList = childIds.get(draft.id) ?? []
    const sizeBytes = dirIndex.sizes.get(draft.id)
    const hostProtectedReason = sources.hostProtectedReason?.get(draft.id)
    rows.push({
      id: draft.id,
      ...(draft.title !== undefined ? { title: draft.title } : {}),
      ...(draft.createdAt !== undefined ? { createdAt: draft.createdAt } : {}),
      ...(draft.cwd !== undefined ? { cwd: draft.cwd } : {}),
      workspaceIds: workspaceOf.get(draft.id) ?? [],
      archived,
      ...(archivedAt !== undefined ? { archivedAt } : {}),
      ...(archivedAt !== undefined && archivedAtSource !== undefined ? { archivedAtSource } : {}),
      ...(draft.lastActivityAt !== undefined ? { lastActivityAt: draft.lastActivityAt } : {}),
      lastActivityReliable: draft.lastActivityReliable,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      running: draft.running,
      ...(hostProtectedReason !== undefined ? { hostProtectedReason } : {}),
      blank: draft.blank,
      ...(draft.origin !== undefined ? { origin: draft.origin } : {}),
      ...(draft.parentId !== undefined ? { parentId: draft.parentId } : {}),
      childIds: childList,
      childCount: childList.length,
      issues,
    })
  }
  rows.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || a.id.localeCompare(b.id))
  return { rows, workspaces, archivedSessionIds, dirIndex, nativeIds }
}

export function emptyLedger(): LedgerDocument {
  return { version: 1, entries: {} }
}
