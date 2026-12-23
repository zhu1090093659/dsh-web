
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

export const OFFICIAL_SQLITE_SEGMENTS_DIR = '.segments'

export const OFFICIAL_SQLITE_APPLICATION_ID = 0x44535043

export const OFFICIAL_SQLITE_USER_VERSION = 3

/**
 * All supported official `@deepseek-ai/dsh-session-persistence-sqlite` schema
 * versions: v1 (frame layout, `traces.trace_uuid`), v2 (event-row layout,
 * `sessions.session_id`), and v3 (event-row + cold archives, `sessions.session_id`).
 */
export const OFFICIAL_SQLITE_USER_VERSIONS: ReadonlySet<number> = new Set([1, 2, 3])

/**
 * Canonical session id for one segment dir name. DSH persistence keys the
 * segment off the session id: a `session-<uuid>` id lands as segment
 * `<uuid>` (and some layouts keep the prefix). One dir maps to exactly one
 * canonical id — the `session-`-prefixed form used everywhere else — so the
 * inventory never produces phantom duplicate rows.
 */
export function canonicalSessionId(segment: string): string {
  return segment.startsWith('session-') ? segment : `session-${segment}`
}

export interface SessionDirIndex {
  byId: Map<string, string>
  sizes: Map<string, number>
  unreadable: string[]
}

function dirSize(path: string): number {
  let total = 0
  let entries: string[]
  try {
    entries = readdirSync(path)
  } catch {
    return 0
  }
  for (const entry of entries) {
    try {
      const entryPath = join(path, entry)
      const stat = lstatSync(entryPath)
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) total += dirSize(entryPath)
      else total += stat.size
    } catch {
      // A vanished entry contributes nothing.
    }
  }
  return total
}

export function isInside(root: string, child: string): boolean {
  const relative = relativeWithin(root, child)
  return relative !== undefined
}

function relativeWithin(root: string, child: string): string | undefined {
  const rootAbs = resolve(root)
  const childAbs = resolve(child)
  if (childAbs === rootAbs) return ''
  if (!childAbs.startsWith(rootAbs + sep)) return undefined
  return childAbs.slice(rootAbs.length + 1)
}

export function indexSessionDirs(sessionsRoot: string): SessionDirIndex {
  const index: SessionDirIndex = { byId: new Map(), sizes: new Map(), unreadable: [] }
  if (!existsSync(sessionsRoot)) return index
  let rootReal: string
  try {
    rootReal = realpathSync(sessionsRoot)
  } catch {
    return index
  }
  let projectDirs: string[]
  try {
    projectDirs = readdirSync(sessionsRoot)
  } catch {
    return index
  }
  for (const project of projectDirs) {
    // Official SQLite segment storage lives under `<sessionsRoot>/.segments`;
    // it is not a project directory and must never be scanned or deleted as one.
    if (project === OFFICIAL_SQLITE_SEGMENTS_DIR) continue
    const projectPath = join(sessionsRoot, project)
    let entries: string[]
    try {
      entries = readdirSync(projectPath)
    } catch {
      continue
    }
    for (const segment of entries) {
      const dirPath = join(projectPath, segment)
      let stat
      try {
        stat = statSync(dirPath)
      } catch {
        continue
      }
      if (!stat.isDirectory()) continue
      let real: string
      try {
        real = realpathSync(dirPath)
      } catch {
        index.unreadable.push(dirPath)
        continue
      }
      if (!isInside(rootReal, real)) {
        // A symlink escaping the sessions root is never managed here.
        index.unreadable.push(dirPath)
        continue
      }
      for (const candidate of [canonicalSessionId(segment)]) {
        if (!index.byId.has(candidate)) {
          index.byId.set(candidate, dirPath)
          index.sizes.set(candidate, dirSize(dirPath))
        }
      }
    }
  }
  return index
}

export function findSessionDir(index: SessionDirIndex, id: string): string | undefined {
  return index.byId.get(id)
}

export function rdbDbPaths(dshHome: string): string[] {
  return [join(dshHome, 'sessions', 'sessions.sqlite'), join(dshHome, 'sessions.sqlite')]
}

export function officialSqliteDbPath(dshHome: string): string {
  return join(dshHome, 'sessions', OFFICIAL_SQLITE_SEGMENTS_DIR, 'sessions.sqlite')
}

function officialSqliteSchemaVersion(db: DatabaseSync): number | undefined {
  const appId = db.prepare('pragma application_id').get() as { application_id?: number } | undefined
  const userVersion = db.prepare('pragma user_version').get() as { user_version?: number } | undefined
  if (appId?.application_id !== OFFICIAL_SQLITE_APPLICATION_ID) return undefined
  if (typeof userVersion?.user_version !== 'number') return undefined
  return OFFICIAL_SQLITE_USER_VERSIONS.has(userVersion.user_version) ? userVersion.user_version : undefined
}

export function isOfficialSessionSqlite(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      return officialSqliteSchemaVersion(db) !== undefined
    } finally {
      db.close()
    }
  } catch {
    return false
  }
}

export function readOfficialSqliteSessionIds(dbPath: string): Set<string> {
  const ids = new Set<string>()
  if (!existsSync(dbPath)) return ids
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const schemaVersion = officialSqliteSchemaVersion(db)
      if (schemaVersion === undefined) return ids
      if (schemaVersion >= 2) {
        const rows = db.prepare('select session_id from sessions').all() as Array<{ session_id?: unknown }>
        for (const row of rows) {
          if (typeof row.session_id === 'string' && row.session_id.length > 0) {
            ids.add(canonicalSessionId(row.session_id))
          }
        }
      } else {
        const rows = db.prepare('select trace_uuid from traces').all() as Array<{ trace_uuid?: unknown }>
        for (const row of rows) {
          if (typeof row.trace_uuid === 'string' && row.trace_uuid.length > 0) {
            ids.add(canonicalSessionId(row.trace_uuid))
          }
        }
      }
    } finally {
      db.close()
    }
  } catch {
  }
  return ids
}

export function hasOfficialSqliteMarker(dshHome: string, id: string, nativeId?: string): boolean {
  const dir = join(dshHome, 'sessions', OFFICIAL_SQLITE_SEGMENTS_DIR)
  if (!existsSync(dir)) return false
  const canonical = canonicalSessionId(id)
  const bare = canonical.startsWith('session-') ? canonical.slice('session-'.length) : canonical
  const spellings = new Set<string>([canonical, bare])
  if (nativeId !== undefined && nativeId.length > 0) spellings.add(nativeId)
  for (const spelling of spellings) {
    const hash = createHash('sha256').update(spelling).digest('hex')
    if (existsSync(join(dir, `${hash}.json`))) return true
  }
  return false
}

export function isSessionRdb(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const appId = db.prepare('pragma application_id').get() as { application_id?: number } | undefined
      const userVersion = db.prepare('pragma user_version').get() as { user_version?: number } | undefined
      return appId?.application_id === 1146308688 && userVersion?.user_version === 1
    } finally {
      db.close()
    }
  } catch {
    return false
  }
}

export function hasRdbSession(dbPath: string, id: string): boolean {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const row = db.prepare('select f_session_id from t_sessions where f_session_id = ? limit 1').get(id) as { f_session_id?: unknown } | undefined
    return row !== undefined
  } finally {
    db.close()
  }
}

export function deleteRdbSession(dbPath: string, id: string): boolean {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('begin')
    try {
      const result = db.prepare('delete from t_sessions where f_session_id = ?').run(id)
      const removed = Number(result.changes) > 0
      db.exec('commit')
      return removed
    } catch (error) {
      try {
        db.exec('rollback')
      } catch {
      }
      throw error
    }
  } finally {
    db.close()
  }
}

/**
 * Physically remove one session directory. The dir must already be resolved
 * from the index (which never follows escaping symlinks); this re-validates
 * the realpath against the sessions root before the recursive removal, so no
 * caller-supplied path can delete anything outside session storage.
 */
export function assertSessionDirInsideRoot(dirPath: string, sessionsRoot: string): string {
  const rootReal = realpathSync(sessionsRoot)
  const real = realpathSync(dirPath)
  if (real === rootReal || !isInside(rootReal, real)) {
    throw new Error(`refusing to remove '${dirPath}': outside the sessions root`)
  }
  return real
}

export function removeSessionDir(dirPath: string, sessionsRoot: string): void {
  const real = assertSessionDirInsideRoot(dirPath, sessionsRoot)
  rmSync(real, { recursive: true, force: false })
}
