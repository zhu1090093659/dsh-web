import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { ArchiveService } from '../src/host/janitor.ts'
import { createFakeHost, fakeContext } from './fixtures.ts'
import {
  OFFICIAL_SQLITE_APPLICATION_ID,
  OFFICIAL_SQLITE_SEGMENTS_DIR,
  OFFICIAL_SQLITE_USER_VERSION,
  hasOfficialSqliteMarker,
  indexSessionDirs,
  isOfficialSessionSqlite,
  officialSqliteDbPath,
  readOfficialSqliteSessionIds,
} from '../src/host/session-files.ts'

const temps: string[] = []

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-archive-sqlite-'))
  temps.push(dir)
  return dir
}

function createOfficialSqliteDb(
  dshHome: string,
  traceIds: readonly string[],
  schemaVersion: 1 | 2 | 3 = OFFICIAL_SQLITE_USER_VERSION,
): string {
  const dbPath = officialSqliteDbPath(dshHome)
  mkdirSync(join(dshHome, 'sessions', OFFICIAL_SQLITE_SEGMENTS_DIR), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    if (schemaVersion === 1) {
      db.exec(`
        CREATE TABLE traces (trace_uuid TEXT PRIMARY KEY, header TEXT NOT NULL, tail_segment_uuid TEXT NOT NULL, inherited_count INTEGER NOT NULL);
        PRAGMA application_id = ${OFFICIAL_SQLITE_APPLICATION_ID};
        PRAGMA user_version = 1;
      `)
      const stmt = db.prepare('INSERT INTO traces (trace_uuid, header, tail_segment_uuid, inherited_count) VALUES (?, ?, ?, ?)')
      for (const id of traceIds) {
        stmt.run(id, '{}', `seg-${id}`, 0)
      }
    } else {
      db.exec(`
        CREATE TABLE sessions (
          session_key INTEGER PRIMARY KEY,
          session_id TEXT NOT NULL UNIQUE,
          header TEXT NOT NULL,
          head_segment_id INTEGER NOT NULL UNIQUE,
          inherited_count INTEGER NOT NULL
        );
        PRAGMA application_id = ${OFFICIAL_SQLITE_APPLICATION_ID};
        PRAGMA user_version = ${schemaVersion};
      `)
      const stmt = db.prepare('INSERT INTO sessions (session_id, header, head_segment_id, inherited_count) VALUES (?, ?, ?, ?)')
      traceIds.forEach((id, index) => {
        stmt.run(id, '{}', index + 1, 0)
      })
    }
  } finally {
    db.close()
  }
  return dbPath
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('official SQLite session persistence compatibility', () => {
  it('operator scanning session directories skips the official .segments storage directory', () => {
    // Given a sessions root holding both a legacy session dir and an official .segments dir with nested folders
    const home = makeHome()
    const legacyDir = join(home, 'sessions', 'proj-a', 'legacy-1')
    const segmentsNested = join(home, 'sessions', '.segments', 'nested-lock')
    mkdirSync(legacyDir, { recursive: true })
    mkdirSync(segmentsNested, { recursive: true })
    writeFileSync(join(legacyDir, 'events.jsonl'), '{}\n')
    // When the sessions root is indexed
    const index = indexSessionDirs(join(home, 'sessions'))
    // Then only the legacy session is indexed and .segments is ignored
    expect([...index.byId.keys()]).toEqual(['session-legacy-1'])
  })

  it('operator inspecting official SQLite persistence reads trace ids and routing markers accurately', () => {
    // Given an official SQLite v3 database with one session, a v1 database with one trace,
    // a cold archive directory under .segments, and a routing marker for another session
    const home = makeHome()
    const dbPath = createOfficialSqliteDb(home, ['sql-1'], 3)
    const coldDir = join(home, 'sessions', OFFICIAL_SQLITE_SEGMENTS_DIR, 'sessions.sqlite.cold')
    mkdirSync(coldDir, { recursive: true })
    writeFileSync(join(coldDir, 'seg-1.jsonl.zst'), 'cold-payload')
    const markerHash = createHash('sha256').update('session-marker-2').digest('hex')
    writeFileSync(join(home, 'sessions', '.segments', `${markerHash}.json`), JSON.stringify({ id: 'session-marker-2', database: dbPath }))
    // When the official SQLite fingerprint, session index, and marker lookup run
    const recognized = isOfficialSessionSqlite(dbPath)
    const ids = readOfficialSqliteSessionIds(dbPath)
    const marked = hasOfficialSqliteMarker(home, 'session-marker-2')
    const unmarked = hasOfficialSqliteMarker(home, 'session-other')
    // Then the v3 database and marker are both recognized cleanly
    expect(recognized).toBe(true)
    expect([...ids]).toEqual(['session-sql-1'])
    expect(marked).toBe(true)
    expect(unmarked).toBe(false)

    const v1Home = makeHome()
    const v1DbPath = createOfficialSqliteDb(v1Home, ['legacy-sql-1'], 1)
    expect(isOfficialSessionSqlite(v1DbPath)).toBe(true)
    expect([...readOfficialSqliteSessionIds(v1DbPath)]).toEqual(['session-legacy-sql-1'])
  })

  it('user physically deleting official SQLite sessions delegates both sessions to native deleteSession without per-target filtering', async () => {
    // Given one official SQLite session and one JSONL session on a host whose registry supports native deletion
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-sql-1', updatedAt: 1000, running: false, blank: false },
        { sessionId: 'session-legacy-2', updatedAt: 2000, running: false, blank: false },
      ],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-sql-1', 'session-legacy-2'] }],
      archivedSessionIds: ['session-sql-1', 'session-legacy-2'],
      persistedIds: ['session-sql-1', 'session-legacy-2'],
    })
    temps.push(host.home)
    createOfficialSqliteDb(host.home, ['session-sql-1'])
    const sqlLockDir = join(host.home, 'sessions', 'proj-a', 'sql-1')
    const legacyDir = join(host.home, 'sessions', 'proj-a', 'legacy-2')
    mkdirSync(sqlLockDir, { recursive: true })
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(sqlLockDir, 'lock.json'), '{"pid":1}')
    writeFileSync(join(legacyDir, 'events.jsonl'), '{"type":"session/start"}\n')
    mkdirSync(join(host.home, 'dsh-session-archive'), { recursive: true })
    writeFileSync(join(host.home, 'dsh-session-archive', 'archive-ledger.json'), JSON.stringify({
      version: 1,
      entries: {
        'session-sql-1': { archivedAt: 10, source: 'manual' },
        'session-legacy-2': { archivedAt: 11, source: 'manual' },
      },
    }))

    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
    await service.start()
    try {
      // When the user requests physical deletion of both sessions
      const response = await service.deleteSessions(['session-sql-1', 'session-legacy-2'])

      // Then both go through native workspaceRegistry.deleteSession and both clean the plugin ledger
      expect(host.registry.deleteSessionCalls.slice().sort()).toEqual(['session-legacy-2', 'session-sql-1'])
      expect(response.results.map((entry) => [entry.id, entry.status]).sort()).toEqual([
        ['session-legacy-2', 'ok'],
        ['session-sql-1', 'ok'],
      ])
      expect(service.ledgerSnapshot().entries).toEqual({})
      expect(host.registry.archivedSessionIds).toEqual([])
      expect(host.registry.workspaces[0]?.sessionIds).toEqual([])
    } finally {
      service.stop()
    }
  })

  it('operator when official SQLite backend reports canDeleteSessions false refuses the whole batch before any mutation', async () => {
    // Given official SQLite storage and a registry whose canDeleteSessions is false, even if a decoy sessionPersistence claims delete:true
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-sql-1', updatedAt: 1000, running: false, blank: false },
        { sessionId: 'session-other-2', updatedAt: 2000, running: false, blank: false },
      ],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-sql-1', 'session-other-2'] }],
      archivedSessionIds: ['session-sql-1', 'session-other-2'],
      persistedIds: ['session-sql-1', 'session-other-2'],
      canDeleteSessions: false,
    })
    temps.push(host.home)
    const dbPath = createOfficialSqliteDb(host.home, ['session-sql-1'])
    const sqlLockDir = join(host.home, 'sessions', 'proj-a', 'sql-1')
    const otherDir = join(host.home, 'sessions', 'proj-a', 'other-2')
    mkdirSync(sqlLockDir, { recursive: true })
    mkdirSync(otherDir, { recursive: true })
    writeFileSync(join(sqlLockDir, 'lock.json'), '{"pid":1}')
    writeFileSync(join(otherDir, 'session.jsonl'), '{}\n')
    const reserveCalls: string[] = []
    const persistence = {
      capabilities: () => ({ delete: true }),
      reserveDeletion: (id: string) => {
        reserveCalls.push(id)
        return Promise.reject(new Error('unexpected plugin-side reservation'))
      },
    }
    const service = new ArchiveService(fakeContext(host, { sessionPersistence: persistence }) as never, { dshHome: host.home })
    await service.start()
    try {
      // When the user asks to delete both sessions physically
      const response = await service.deleteSessions(['session-sql-1', 'session-other-2'])

      // Then capability refusal lands before deleteSession and neither native reservation nor filesystem state is touched
      expect(response.results.map((entry) => [entry.status, entry.reason])).toEqual([
        ['failed', 'missing-seam'],
        ['failed', 'missing-seam'],
      ])
      expect(host.registry.deleteSessionCalls).toEqual([])
      expect(reserveCalls).toEqual([])
      expect(existsSync(sqlLockDir)).toBe(true)
      expect(existsSync(otherDir)).toBe(true)
      expect(readOfficialSqliteSessionIds(dbPath).size).toBe(1)
      expect(host.registry.archivedSessionIds.slice().sort()).toEqual(['session-other-2', 'session-sql-1'])
      expect(host.registry.workspaces[0]?.sessionIds.slice().sort()).toEqual(['session-other-2', 'session-sql-1'])
    } finally {
      service.stop()
    }
  })

  it('user deleting a three-generation family with an official SQLite middle member sends only the root to native deleteSession', async () => {
    // Given GP(JSONL) -> P(official SQLite marker) -> C(JSONL) and an independent JSONL session, all archived
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-gp', updatedAt: 40 },
        { sessionId: 'session-p', updatedAt: 30, parentSessionId: 'session-gp' },
        { sessionId: 'session-c', updatedAt: 20, parentSessionId: 'session-p' },
        { sessionId: 'session-free', updatedAt: 10 },
      ],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-gp', 'session-p', 'session-c', 'session-free'] }],
      archivedSessionIds: ['session-gp', 'session-p', 'session-c', 'session-free'],
      persistedIds: ['session-gp', 'session-p', 'session-c', 'session-free'],
    })
    temps.push(host.home)
    mkdirSync(join(host.home, 'sessions', '.segments'), { recursive: true })
    const markerHash = createHash('sha256').update('session-p').digest('hex')
    writeFileSync(join(host.home, 'sessions', '.segments', `${markerHash}.json`), JSON.stringify({ id: 'session-p' }))
    const gpDir = join(host.home, 'sessions', 'proj-a', 'gp')
    const cDir = join(host.home, 'sessions', 'proj-a', 'c')
    const freeDir = join(host.home, 'sessions', 'proj-a', 'free')
    for (const dir of [gpDir, cDir, freeDir]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'session.jsonl'), '{}\n')
    }
    mkdirSync(join(host.home, 'dsh-session-archive'), { recursive: true })
    writeFileSync(join(host.home, 'dsh-session-archive', 'archive-ledger.json'), JSON.stringify({
      version: 1,
      entries: Object.fromEntries(['session-gp', 'session-p', 'session-c', 'session-free'].map((id) => [id, { archivedAt: 10, source: 'manual' }])),
    }))
    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
    await service.start()
    try {
      // When deleting from the grandparent while also selecting session-free
      const response = await service.deleteSessions(['session-gp', 'session-free'])

      // Then native deletion receives only the two family roots and every member completes without half-deletion
      expect(host.registry.deleteSessionCalls.slice().sort()).toEqual(['session-free', 'session-gp'])
      expect(response.results).toHaveLength(4)
      expect(response.results.every((entry) => entry.status === 'ok')).toBe(true)
      expect(service.ledgerSnapshot().entries).toEqual({})
      expect(host.registry.archivedSessionIds).toEqual([])
      expect(host.registry.workspaces[0]?.sessionIds).toEqual([])
    } finally {
      service.stop()
    }
  })
})
