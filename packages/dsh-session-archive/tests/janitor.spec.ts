// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ArchiveService, BusyError, PlanMismatchError } from '../src/host/janitor.ts'
import { writeJsonAtomic } from '../src/host/ledger.ts'
import { hasRdbSession } from '../src/host/session-files.ts'
import { fakeContext, writeProjcache, type FakeHost } from './fixtures.ts'
import { createFakeHost } from './fixtures.ts'

function makeService(host: FakeHost, config: Record<string, unknown> = {}): ArchiveService {
  const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
  service.applyConfig({ enabled: true, ...config })
  return service
}

function writeSessionDir(host: FakeHost, id: string, size = 64): string {
  const project = join(host.home, 'sessions', '--Users-demo--')
  mkdirSync(project, { recursive: true })
  const dir = join(project, id.startsWith('session-') ? id.slice('session-'.length) : id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.jsonl.zstd'), Buffer.alloc(size, 5))
  return dir
}

async function seedLedger(host: FakeHost, entries: Record<string, { archivedAt: number; source: 'manual' | 'auto' }>): Promise<void> {
  await writeJsonAtomic(join(host.home, 'dsh-session-archive', 'archive-ledger.json'), { version: 1, entries })
}

async function settledService(host: FakeHost, config?: Record<string, unknown>): Promise<ArchiveService> {
  const service = makeService(host, config)
  await service.start()
  return service
}

describe('archive / unarchive ledger', () => {
  it('records a reliable archive time and is idempotent on re-archive', async () => {
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-a', updatedAt: 1 }], persistedIds: ['session-a'] })
    const service = await settledService(host)
    const first = await service.archive(['session-a'], 'manual')
    expect(first.results).toEqual([{ id: 'session-a', status: 'ok' }])
    const at1 = service.ledgerSnapshot().entries['session-a']?.archivedAt
    expect(at1).toBeGreaterThan(0)

    const second = await service.archive(['session-a'], 'manual')
    expect(second.results).toEqual([{ id: 'session-a', status: 'skipped', reason: 'already-archived' }])
    expect(service.ledgerSnapshot().entries['session-a']?.archivedAt).toBe(at1)
    expect(host.registry.archivedSessionIds).toEqual(['session-a'])
  })

  it('drops the ledger entry on unarchive, so a re-archive restarts the clock', async () => {
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-a', updatedAt: 1 }], persistedIds: ['session-a'] })
    const service = await settledService(host)
    await service.archive(['session-a'], 'auto')
    expect(service.ledgerSnapshot().entries['session-a']).toBeDefined()

    const response = await service.unarchive(['session-a'])
    expect(response.results).toEqual([{ id: 'session-a', status: 'ok' }])
    expect(host.registry.archivedSessionIds).toEqual([])
    expect(service.ledgerSnapshot().entries['session-a']).toBeUndefined()

    const again = await service.archive(['session-a'], 'manual')
    expect(again.results).toEqual([{ id: 'session-a', status: 'ok' }])
    expect(service.ledgerSnapshot().entries['session-a']?.archivedAt).toBeGreaterThanOrEqual(0)
  })

  it('skips unarchive for sessions not archived', async () => {
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-a', updatedAt: 1 }] })
    const service = await settledService(host)
    const response = await service.unarchive(['session-a'])
    expect(response.results).toEqual([{ id: 'session-a', status: 'skipped', reason: 'not-archived' }])
  })
})

describe('physical delete', () => {
  it('removes the directory, archive marker, workspace row, projcache entry, and ledger entry', async () => {
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-del', updatedAt: 10, cwd: '/Users/demo' }],
      workspaces: [{ id: 'ws-1', path: '/Users/demo', title: 'Demo', sessionIds: ['session-del'] }],
      archivedSessionIds: ['session-del'],
      persistedIds: ['session-del'],
    })
    const dir = writeSessionDir(host, 'session-del')
    writeProjcache(host.home, { 'session-del': { title: 'Doomed', createdAt: 5 } })
    await seedLedger(host, { 'session-del': { archivedAt: 123, source: 'manual' } })
    const service = await settledService(host)

    const response = await service.deleteSessions(['session-del'], { expectedTotal: 1 })
    expect(response.results).toEqual([{ id: 'session-del', status: 'ok' }])
    expect(response.freedBytes).toBe(64)
    expect(existsSync(dir)).toBe(false)
    expect(host.registry.archivedSessionIds).toEqual([])
    expect(host.registry.workspaces[0]?.sessionIds).toEqual([])
    const projcache = JSON.parse((await import('node:fs')).readFileSync(join(host.home, 'storages', 'session_projcache.json'), 'utf8'))
    expect(projcache.tables.sessions['session-del']).toBeUndefined()
    expect(service.ledgerSnapshot().entries['session-del']).toBeUndefined()
  })

  it('deletes the whole family when the parent is targeted, cascading to sub-sessions', async () => {
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-p', updatedAt: 10 },
        { sessionId: 'session-c', updatedAt: 9, parentSessionId: 'session-p' },
      ],
      persistedIds: ['session-p', 'session-c'],
    })
    const parentDir = writeSessionDir(host, 'session-p')
    const childDir = writeSessionDir(host, 'session-c')
    const service = await settledService(host)
    const response = await service.deleteSessions(['session-p'])
    expect(response.results.map((entry) => entry.id).sort()).toEqual(['session-c', 'session-p'])
    expect(existsSync(parentDir)).toBe(false)
    expect(existsSync(childDir)).toBe(false)
  })

  it('skips running sessions with a reason', async () => {
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-run', updatedAt: 10, running: true }, { sessionId: 'session-ok', updatedAt: 9 }],
      persistedIds: ['session-run', 'session-ok'],
    })
    writeSessionDir(host, 'session-run')
    const dirOk = writeSessionDir(host, 'session-ok')
    const service = await settledService(host)
    const response = await service.deleteSessions(['session-run', 'session-ok'])
    const byId = new Map(response.results.map((entry) => [entry.id, entry]))
    expect(byId.get('session-run')?.status).toBe('skipped')
    expect(byId.get('session-run')?.reason).toBe('running')
    expect(byId.get('session-ok')?.status).toBe('ok')
    expect(existsSync(dirOk)).toBe(false)
  })

  it('protects the client-declared current session', async () => {
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-cur', updatedAt: 10 }], persistedIds: ['session-cur'] })
    writeSessionDir(host, 'session-cur')
    const service = await settledService(host)
    const response = await service.deleteSessions(['session-cur'], { currentSessionId: 'session-cur' })
    expect(response.results).toEqual([{ id: 'session-cur', status: 'skipped', reason: 'current' }])
  })

  it('protects live (in-use) sessions even when the feed shows them idle', async () => {
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-live', updatedAt: 10, running: false }],
      persistedIds: ['session-live'],
      liveIds: ['session-live'],
    })
    writeSessionDir(host, 'session-live')
    const service = await settledService(host)
    const response = await service.deleteSessions(['session-live'])
    expect(response.results[0]?.status).toBe('skipped')
    expect(response.results[0]?.reason).toBe('attached')
  })

  it('operator sees attachment and in-flight facts in the served inventory', async () => {
    // Given one session the host process holds open, one it is mutating, and one idle
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-attached', updatedAt: 3 },
        { sessionId: 'session-inflight', updatedAt: 2 },
        { sessionId: 'session-idle', updatedAt: 1 },
      ],
      persistedIds: ['session-attached', 'session-inflight', 'session-idle'],
      liveIds: ['session-attached'],
    })
    const service = await settledService(host)

    // When a delete of the in-flight session is stalled at its first seam
    let entered = (): void => {}
    const reachedSeam = new Promise<void>((resolve) => { entered = resolve })
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const unarchiveSession = host.registry.unarchiveSession
    host.registry.unarchiveSession = async (id: string) => {
      entered()
      await gate
      await unarchiveSession(id)
    }
    const deleting = service.deleteSessions(['session-inflight'])
    await reachedSeam
    const during = new Map((await service.inventory()).rows.map((row) => [row.id, row]))

    // Then the served inventory carries exactly those two facts, and nothing on the idle row
    expect(during.get('session-attached')?.hostProtectedReason).toBe('attached')
    expect(during.get('session-inflight')?.hostProtectedReason).toBe('in-flight')
    expect(during.get('session-idle') && 'hostProtectedReason' in during.get('session-idle')!).toBe(false)

    release()
    await deleting
    const after = new Map((await service.inventory()).rows.map((row) => [row.id, row]))
    expect(
      after.get('session-inflight') !== undefined && 'hostProtectedReason' in (after.get('session-inflight') as object),
    ).toBe(false)
    expect(
      after.get('session-idle') !== undefined && 'hostProtectedReason' in (after.get('session-idle') as object),
    ).toBe(false)
  })

  it('skips the entire family when a descendant is running (no half-deleted families)', async () => {
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-p', updatedAt: 10 },
        { sessionId: 'session-c', updatedAt: 9, parentSessionId: 'session-p', running: true },
      ],
      persistedIds: ['session-p', 'session-c'],
    })
    const parentDir = writeSessionDir(host, 'session-p')
    const childDir = writeSessionDir(host, 'session-c')
    const service = await settledService(host)
    const response = await service.deleteSessions(['session-p'])
    for (const entry of response.results) {
      expect(entry.status).toBe('skipped')
      expect(entry.reason).toBe('family-protected')
    }
    expect(existsSync(parentDir)).toBe(true)
    expect(existsSync(childDir)).toBe(true)
  })

  it('aborts with a plan mismatch when the confirmed total disagrees', async () => {
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-p', updatedAt: 10 },
        { sessionId: 'session-c', updatedAt: 9, parentSessionId: 'session-p' },
      ],
      persistedIds: ['session-p', 'session-c'],
    })
    writeSessionDir(host, 'session-p')
    writeSessionDir(host, 'session-c')
    const service = await settledService(host)
    await expect(service.deleteSessions(['session-p'], { expectedTotal: 1 })).rejects.toBeInstanceOf(PlanMismatchError)
    expect(host.registry.archivedSessionIds).toEqual([])
  })

  it('keeps succeeded entries successful when a sibling fails (partial failure)', async () => {
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-a', updatedAt: 10 }, { sessionId: 'session-b', updatedAt: 9 }],
      persistedIds: ['session-a', 'session-b'],
    })
    writeSessionDir(host, 'session-a')
    const dirB = writeSessionDir(host, 'session-b')
    const { symlinkSync, rmSync } = await import('node:fs')
    rmSync(dirB, { recursive: true })
    const outside = mkdtempSync(join(tmpdir(), 'dsh-session-archive-outside-'))
    symlinkSync(outside, dirB)

    const service = await settledService(host)
    const response = await service.deleteSessions(['session-a', 'session-b'])
    const byId = new Map(response.results.map((entry) => [entry.id, entry]))
    expect(byId.get('session-a')?.status).toBe('ok')
    expect(byId.get('session-b')?.status).toBe('failed')
    expect(existsSync(join(host.home, 'sessions'))).toBe(true)
  })
})

describe('reservation-backed physical delete', () => {
  interface FakeReservationOptions {
    deleteSupported?: boolean
    capabilitiesThrows?: boolean
    lockOwnedIds?: readonly string[]
    unsupportedIds?: readonly string[]
    deleteFailIds?: readonly string[]
    removeDirsOnDelete?: boolean
    beforeReserve?: (id: string) => void
  }

  function makeFakePersistence(dirsById: Readonly<Record<string, string>>, options: FakeReservationOptions = {}) {
    const reservedIds: string[] = []
    const releasedIds: string[] = []
    const deletedIds: string[] = []
    const activeIds = new Set<string>()
    const face = {
      capabilities: () => {
        if (options.capabilitiesThrows) throw new Error('capabilities probe failed')
        return { delete: options.deleteSupported !== false }
      },
      reserveDeletion: async (id: string) => {
        reservedIds.push(id)
        options.beforeReserve?.(id)
        if (activeIds.has(id) || options.lockOwnedIds?.includes(id) === true) {
          throw Object.assign(new Error(`session "${id}" is already owned by an active write handle`), { name: 'SessionAlreadyOwnedError' })
        }
        if (options.deleteSupported === false || options.unsupportedIds?.includes(id) === true) {
          throw Object.assign(new Error(`Session "${id}" cannot be deleted`), { code: 'SESSION_DELETE_UNSUPPORTED' })
        }
        activeIds.add(id)
        let state: 'held' | 'deleted' | 'released' = 'held'
        return {
          delete: async () => {
            if (state !== 'held') throw new Error(`reservation is already ${state}`)
            if (options.deleteFailIds?.includes(id) === true) throw new Error(`rename failed for ${id}`)
            state = 'deleted'
            activeIds.delete(id)
            deletedIds.push(id)
            const dir = dirsById[id]
            if (options.removeDirsOnDelete !== false && dir !== undefined) rmSync(dir, { recursive: true, force: true })
          },
          release: async () => {
            if (state !== 'held') return
            state = 'released'
            activeIds.delete(id)
            releasedIds.push(id)
          },
        }
      },
    }
    return { face, reservedIds, releasedIds, deletedIds, activeIds }
  }

  async function persistenceService(host: FakeHost, persistence: unknown, config: Record<string, unknown> = {}): Promise<ArchiveService> {
    const service = new ArchiveService(fakeContext(host, { sessionPersistence: persistence }) as never, { dshHome: host.home })
    service.applyConfig({ enabled: true, ...config })
    await service.start()
    return service
  }

  it('user deleting on a persistence host with delete capability removes the directory via reservation.delete and cleans bookkeeping', async () => {
    // Given an archived session with a directory, ledger entry, and a backend whose reservation.delete removes that directory
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-del', updatedAt: 10 }],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-del'] }],
      archivedSessionIds: ['session-del'],
      persistedIds: ['session-del'],
    })
    const dir = writeSessionDir(host, 'session-del')
    await seedLedger(host, { 'session-del': { archivedAt: 123, source: 'manual' } })
    const fake = makeFakePersistence({ 'session-del': dir })
    const service = await persistenceService(host, fake.face)
    try {
      // When the user physically deletes the session
      const response = await service.deleteSessions(['session-del'], { expectedTotal: 1 })

      // Then reservation.delete removed the directory on disk and unlisting plus ledger cleanup succeeded
      expect(response.results).toEqual([{ id: 'session-del', status: 'ok' }])
      expect(response.freedBytes).toBe(64)
      expect(fake.reservedIds).toEqual(['session-del'])
      expect(fake.deletedIds).toEqual(['session-del'])
      expect(existsSync(dir)).toBe(false)
      expect(host.registry.archivedSessionIds).toEqual([])
      expect(host.registry.workspaces[0]?.sessionIds).toEqual([])
      expect(service.ledgerSnapshot().entries['session-del']).toBeUndefined()
      expect(fake.activeIds.size).toBe(0)
      expect(fake.releasedIds).toEqual([])
    } finally {
      service.stop()
    }
  })

  it('user reserves native id spellings and releases every reservation in finally after successful deletes', async () => {
    // Given a session whose native id is a bare uuid and whose canonical row id is prefixed
    const bare = '550e8400-e29b-41d4-a716-446655440000'
    const canonical = `session-${bare}`
    const host = createFakeHost({
      feedItems: [{ sessionId: bare, updatedAt: 10 }],
      persistedIds: [bare],
      archivedSessionIds: [bare],
    })
    const dir = writeSessionDir(host, canonical)
    const fake = makeFakePersistence({ [bare]: dir }, {})
    const service = await persistenceService(host, fake.face)
    try {
      // When the user deletes the canonical session id
      const response = await service.deleteSessions([canonical])

      // Then reserveDeletion received the native spelling and release ran after delete without throwing
      expect(response.results).toEqual([{ id: canonical, status: 'ok' }])
      expect(fake.reservedIds).toEqual([bare])
      expect(fake.deletedIds).toEqual([bare])
      expect(fake.activeIds.size).toBe(0)
      expect(existsSync(dir)).toBe(false)
    } finally {
      service.stop()
    }
  })

  it('operator with a partial persistence seam missing reserveDeletion keeps the legacy removeSessionDir path', async () => {
    // Given a host whose sessionPersistence lacks reserveDeletion (only capabilities present)
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-legacy', updatedAt: 10 }],
      persistedIds: ['session-legacy'],
    })
    const dir = writeSessionDir(host, 'session-legacy')
    const partial = { capabilities: () => ({ delete: true }) }
    const service = await persistenceService(host, partial)
    try {
      // When the user physically deletes the session
      const response = await service.deleteSessions(['session-legacy'])

      // Then the legacy path removes the directory on disk
      expect(response.results).toEqual([{ id: 'session-legacy', status: 'ok' }])
      expect(existsSync(dir)).toBe(false)
    } finally {
      service.stop()
    }
  })

  it('user gets an explicit missing-seam refusal before any change when capabilities.delete is false', async () => {
    // Given two archived sessions with directories, workspace links, and ledger entries on a delete:false backend
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-a', updatedAt: 10 }, { sessionId: 'session-b', updatedAt: 9 }],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-a', 'session-b'] }],
      persistedIds: ['session-a', 'session-b'],
      archivedSessionIds: ['session-a', 'session-b'],
    })
    const dirA = writeSessionDir(host, 'session-a')
    const dirB = writeSessionDir(host, 'session-b')
    await seedLedger(host, {
      'session-a': { archivedAt: 100, source: 'manual' },
      'session-b': { archivedAt: 101, source: 'manual' },
    })
    const fake = makeFakePersistence({ 'session-a': dirA, 'session-b': dirB }, { deleteSupported: false })
    const service = await persistenceService(host, fake.face)
    try {
      // When the user requests physical deletion of both
      const response = await service.deleteSessions(['session-a', 'session-b'])

      // Then both fail with missing-seam and archive, workspace, ledger, and dirs are untouched
      expect(response.results.map(entry => entry.status)).toEqual(['failed', 'failed'])
      expect(response.results.map(entry => entry.reason)).toEqual(['missing-seam', 'missing-seam'])
      expect(fake.reservedIds).toEqual([])
      expect(existsSync(dirA)).toBe(true)
      expect(existsSync(dirB)).toBe(true)
      expect(host.registry.archivedSessionIds).toEqual(['session-a', 'session-b'])
      expect(host.registry.workspaces[0]?.sessionIds).toEqual(['session-a', 'session-b'])
      expect(service.ledgerSnapshot().entries['session-a']?.archivedAt).toBe(100)
      expect(service.ledgerSnapshot().entries['session-b']?.archivedAt).toBe(101)
    } finally {
      service.stop()
    }
  })

  it('operator refuses a write-locked family before any mutation and rolls back its earlier reservations while deleting other families', async () => {
    // Given a parent+child family whose child is write-locked elsewhere and an independent idle session
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-p', updatedAt: 10 },
        { sessionId: 'session-c', updatedAt: 9, parentSessionId: 'session-p' },
        { sessionId: 'session-free', updatedAt: 8 },
      ],
      persistedIds: ['session-p', 'session-c', 'session-free'],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-p', 'session-c', 'session-free'] }],
      archivedSessionIds: ['session-p', 'session-c', 'session-free'],
    })
    const dirP = writeSessionDir(host, 'session-p')
    const dirC = writeSessionDir(host, 'session-c')
    const dirFree = writeSessionDir(host, 'session-free')
    await seedLedger(host, {
      'session-p': { archivedAt: 100, source: 'manual' },
      'session-c': { archivedAt: 101, source: 'manual' },
      'session-free': { archivedAt: 102, source: 'manual' },
    })
    const fake = makeFakePersistence(
      { 'session-p': dirP, 'session-c': dirC, 'session-free': dirFree },
      { lockOwnedIds: ['session-c'] },
    )
    const service = await persistenceService(host, fake.face)
    try {
      // When the user deletes all three sessions
      const response = await service.deleteSessions(['session-p', 'session-free'])
      const byId = new Map(response.results.map(entry => [entry.id, entry]))

      // Then the whole locked family fails busy untouched, its parent reservation is released, and the free session is deleted
      expect(byId.get('session-p')).toMatchObject({ status: 'failed', reason: 'busy' })
      expect(byId.get('session-c')).toMatchObject({ status: 'failed', reason: 'busy' })
      expect(byId.get('session-p')?.detail).toContain('write lock')
      expect(byId.get('session-free')).toEqual({ id: 'session-free', status: 'ok' })
      expect(existsSync(dirP)).toBe(true)
      expect(existsSync(dirC)).toBe(true)
      expect(existsSync(dirFree)).toBe(false)
      expect(fake.releasedIds).toContain('session-p')
      expect(fake.activeIds.size).toBe(0)
      expect(host.registry.archivedSessionIds.sort()).toEqual(['session-c', 'session-p'])
      expect(host.registry.workspaces[0]?.sessionIds.sort()).toEqual(['session-c', 'session-p'])
      expect(service.ledgerSnapshot().entries['session-p']?.archivedAt).toBe(100)
      expect(service.ledgerSnapshot().entries['session-c']?.archivedAt).toBe(101)
      expect(service.ledgerSnapshot().entries['session-free']).toBeUndefined()
    } finally {
      service.stop()
    }
  })

  it('operator reserves a family once per member and never reserves families skipped by family-protected', async () => {
    // Given parent and child both directly selected and a protected family whose child runs
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-p', updatedAt: 10 },
        { sessionId: 'session-c', updatedAt: 9, parentSessionId: 'session-p' },
        { sessionId: 'session-pp', updatedAt: 8 },
        { sessionId: 'session-pc', updatedAt: 7, parentSessionId: 'session-pp', running: true },
      ],
      persistedIds: ['session-p', 'session-c', 'session-pp', 'session-pc'],
    })
    const dirP = writeSessionDir(host, 'session-p')
    const dirC = writeSessionDir(host, 'session-c')
    const dirPP = writeSessionDir(host, 'session-pp')
    writeSessionDir(host, 'session-pc')
    const fake = makeFakePersistence({ 'session-p': dirP, 'session-c': dirC })
    const service = await persistenceService(host, fake.face)
    try {
      // When the user deletes the parent, child, and protected parent directly
      const response = await service.deleteSessions(['session-c', 'session-p', 'session-pp'])

      // Then each target in the safe family is reserved once and removed from disk and the protected family is never reserved
      expect(response.results.filter(entry => entry.status === 'ok').map(entry => entry.id).sort()).toEqual(['session-c', 'session-p'])
      expect(fake.reservedIds.slice().sort()).toEqual(['session-c', 'session-p'])
      expect(response.results.filter(entry => entry.reason === 'family-protected').map(entry => entry.id).sort()).toEqual(['session-pc', 'session-pp'])
      expect(existsSync(dirP)).toBe(false)
      expect(existsSync(dirC)).toBe(false)
      expect(existsSync(dirPP)).toBe(true)
    } finally {
      service.stop()
    }
  })

  it('operator maps SESSION_DELETE_UNSUPPORTED rejections from reserveDeletion to missing-seam without legacy rm', async () => {
    // Given capabilities claims delete:true but reserveDeletion refuses with SESSION_DELETE_UNSUPPORTED
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-u', updatedAt: 10 }],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-u'] }],
      archivedSessionIds: ['session-u'],
      persistedIds: ['session-u'],
    })
    const dir = writeSessionDir(host, 'session-u')
    const fake = makeFakePersistence({ 'session-u': dir }, { unsupportedIds: ['session-u'], removeDirsOnDelete: false })
    const service = await persistenceService(host, fake.face)
    try {
      // When the user deletes the session
      const response = await service.deleteSessions(['session-u'])

      // Then the refusal is missing-seam with the code in detail and no state or directory changed
      expect(response.results).toEqual([expect.objectContaining({ id: 'session-u', status: 'failed', reason: 'missing-seam' })])
      expect(response.results[0]?.detail).toContain('SESSION_DELETE_UNSUPPORTED')
      expect(existsSync(dir)).toBe(true)
      expect(host.registry.archivedSessionIds).toEqual(['session-u'])
      expect(host.registry.workspaces[0]?.sessionIds).toEqual(['session-u'])
    } finally {
      service.stop()
    }
  })

  it('operator keeps failed storage deletes retryable and releases their still-held reservations', async () => {
    // Given two reserved sessions where the second reservation.delete fails once during rename
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-a', updatedAt: 10 }, { sessionId: 'session-b', updatedAt: 9 }],
      persistedIds: ['session-a', 'session-b'],
      archivedSessionIds: ['session-a', 'session-b'],
    })
    const dirA = writeSessionDir(host, 'session-a')
    const dirB = writeSessionDir(host, 'session-b')
    await seedLedger(host, {
      'session-a': { archivedAt: 100, source: 'manual' },
      'session-b': { archivedAt: 101, source: 'manual' },
    })
    const failOnce: string[] = ['session-b']
    const fake = makeFakePersistence(
      { 'session-a': dirA, 'session-b': dirB },
      { deleteFailIds: failOnce },
    )
    const service = await persistenceService(host, fake.face)
    try {
      // When the first delete runs
      const first = await service.deleteSessions(['session-a', 'session-b'])
      const byId = new Map(first.results.map(entry => [entry.id, entry]))

      // Then session-a succeeded, session-b kept its ledger entry and directory and had its reservation released
      expect(byId.get('session-a')?.status).toBe('ok')
      expect(byId.get('session-b')?.status).toBe('failed')
      expect(byId.get('session-b')?.reason).toBe('error')
      expect(existsSync(dirA)).toBe(false)
      expect(existsSync(dirB)).toBe(true)
      expect(service.ledgerSnapshot().entries['session-b']?.archivedAt).toBe(101)
      expect(service.ledgerSnapshot().entries['session-a']).toBeUndefined()
      expect(fake.releasedIds).toEqual(['session-b'])
      expect(fake.activeIds.size).toBe(0)

      // When the user retries the failed session after clearing the transient failure
      failOnce.length = 0
      const second = await service.deleteSessions(['session-b'])

      // Then the retry completes and releases nothing further on an already-deleted reservation
      expect(second.results).toEqual([{ id: 'session-b', status: 'ok' }])
      expect(existsSync(dirB)).toBe(false)
      expect(fake.activeIds.size).toBe(0)
    } finally {
      service.stop()
    }
  })

  it('user auto-delete cycles on a persistence host reserve expired archives before deleting them', async () => {
    // Given an expired archived session with a ledger entry and a session whose reservation is write-locked
    const now = Date.now()
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-expired', updatedAt: now - 10 * 86_400_000 },
        { sessionId: 'session-locked', updatedAt: now - 10 * 86_400_000 },
      ],
      persistedIds: ['session-expired', 'session-locked'],
      archivedSessionIds: ['session-expired', 'session-locked'],
    })
    const dirExpired = writeSessionDir(host, 'session-expired')
    const dirLocked = writeSessionDir(host, 'session-locked')
    await seedLedger(host, {
      'session-expired': { archivedAt: now - 10 * 86_400_000, source: 'manual' },
      'session-locked': { archivedAt: now - 10 * 86_400_000, source: 'manual' },
    })
    const fake = makeFakePersistence(
      { 'session-expired': dirExpired, 'session-locked': dirLocked },
      { lockOwnedIds: ['session-locked'] },
    )
    const service = await persistenceService(host, fake.face, { autoDeleteEnabled: true, autoDeleteDays: 7 })
    try {
      // When the automatic delete cycle runs
      const stats = await service.runAutoCycle('delete')

      // Then only the reservable expired session is physically deleted and the locked one stays archived
      expect(stats).toMatchObject({ total: 2, ok: 1, skipped: 0, failed: 1 })
      expect(existsSync(dirExpired)).toBe(false)
      expect(existsSync(dirLocked)).toBe(true)
      expect(host.registry.archivedSessionIds).toEqual(['session-locked'])
      expect(fake.deletedIds).toEqual(['session-expired'])
      expect(fake.activeIds.size).toBe(0)
    } finally {
      service.stop()
    }
  })

  function createSessionRdb(home: string, ids: readonly string[]): string {
    const dbPath = join(home, 'sessions', 'sessions.sqlite')
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('pragma application_id = 1146308688')
      db.exec('pragma user_version = 1')
      db.exec('create table t_sessions (f_session_id text primary key, f_created_at integer)')
      const stmt = db.prepare('insert into t_sessions (f_session_id, f_created_at) values (?, ?)')
      ids.forEach((id, index) => { stmt.run(id, index + 1) })
    } finally {
      db.close()
    }
    return dbPath
  }

  function projcacheSessionKeys(home: string): string[] {
    const parsed = JSON.parse(readFileSync(join(home, 'storages', 'session_projcache.json'), 'utf8')) as {
      tables?: { sessions?: Record<string, unknown> }
    }
    return Object.keys(parsed.tables?.sessions ?? {}).sort()
  }

  it('user persistence-backed delete routes rdb rows, jsonl dirs, and pure no-data residue without empty reservations', async () => {
    // Given rdb-only rows (one feed-listed, one archive-only carrying no-data), one jsonl dir, and one pure no-data residue
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-rdb-feed', updatedAt: 40 },
        { sessionId: 'session-jsonl', updatedAt: 30 },
      ],
      workspaces: [{
        id: 'ws-1',
        path: '/repo',
        title: 'Repo',
        sessionIds: ['session-rdb-feed', 'session-jsonl', 'session-rdb-archived', 'session-nodata-pure'],
      }],
      archivedSessionIds: ['session-rdb-feed', 'session-jsonl', 'session-rdb-archived', 'session-nodata-pure'],
    })
    const dbPath = createSessionRdb(host.home, ['session-rdb-feed', 'session-rdb-archived', 'session-rdb-keep'])
    const dirJsonl = writeSessionDir(host, 'session-jsonl')
    await seedLedger(host, {
      'session-rdb-feed': { archivedAt: 100, source: 'manual' },
      'session-jsonl': { archivedAt: 101, source: 'manual' },
      'session-rdb-archived': { archivedAt: 102, source: 'manual' },
      'session-nodata-pure': { archivedAt: 103, source: 'manual' },
    })
    writeProjcache(host.home, {
      'session-rdb-feed': { title: 'Rdb feed' },
      'session-rdb-archived': { title: 'Rdb archived' },
      'session-jsonl': { title: 'Jsonl' },
      'session-nodata-pure': { title: 'No data pure' },
    })
    const fake = makeFakePersistence({ 'session-jsonl': dirJsonl })
    const service = await persistenceService(host, fake.face)
    try {
      // When all four sessions are physically deleted through the persistence-backed path
      const response = await service.deleteSessions([
        'session-rdb-feed',
        'session-jsonl',
        'session-rdb-archived',
        'session-nodata-pure',
      ])

      // Then only the jsonl directory was reserved, both rdb rows and the residue cleared, and unrelated rdb data survived
      expect(response.results.map(entry => [entry.id, entry.status])).toEqual([
        ['session-rdb-feed', 'ok'],
        ['session-jsonl', 'ok'],
        ['session-rdb-archived', 'ok'],
        ['session-nodata-pure', 'ok'],
      ])
      expect(fake.reservedIds).toEqual(['session-jsonl'])
      expect(fake.deletedIds).toEqual(['session-jsonl'])
      expect(existsSync(dirJsonl)).toBe(false)
      expect(hasRdbSession(dbPath, 'session-rdb-feed')).toBe(false)
      expect(hasRdbSession(dbPath, 'session-rdb-archived')).toBe(false)
      expect(hasRdbSession(dbPath, 'session-rdb-keep')).toBe(true)
      expect(host.registry.archivedSessionIds).toEqual([])
      expect(host.registry.workspaces[0]?.sessionIds).toEqual([])
      expect(service.ledgerSnapshot().entries).toEqual({})
      expect(projcacheSessionKeys(host.home)).toEqual([])
      expect(fake.activeIds.size).toBe(0)
    } finally {
      service.stop()
    }
  })

  it('operator keeps directory, ledger, and projcache retryable when reservation.delete leaves the directory on disk', async () => {
    // Given a feed-listed archived session whose backend reservation.delete does not remove its unrecognized on-disk directory
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-dirproof', updatedAt: 10 }],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-dirproof'] }],
      archivedSessionIds: ['session-dirproof'],
      persistedIds: ['session-dirproof'],
    })
    const dir = writeSessionDir(host, 'session-dirproof')
    await seedLedger(host, { 'session-dirproof': { archivedAt: 123, source: 'manual' } })
    writeProjcache(host.home, { 'session-dirproof': { title: 'Dir proof' } })
    const fakeOptions: { removeDirsOnDelete: boolean } = { removeDirsOnDelete: false }
    const fake = makeFakePersistence({ 'session-dirproof': dir }, fakeOptions)
    const service = await persistenceService(host, fake.face)
    try {
      // When the first physical delete leaves the directory on disk and a second runs after the backend can remove it
      const first = await service.deleteSessions(['session-dirproof'], { expectedTotal: 1 })
      const retainedDirAfterFirst = existsSync(dir)
      const retainedLedgerAtAfterFirst = service.ledgerSnapshot().entries['session-dirproof']?.archivedAt
      const retainedProjcacheAfterFirst = projcacheSessionKeys(host.home)
      fakeOptions.removeDirsOnDelete = true
      const second = await service.deleteSessions(['session-dirproof'], { expectedTotal: 1 })

      // Then the first failed proof keeping ledger, projcache, and directory, and the retry removed them all
      expect(first.results[0]).toMatchObject({ id: 'session-dirproof', status: 'failed', reason: 'error' })
      expect(first.results[0]?.detail).toContain('session directory still present after reservation.delete()')
      expect(first.freedBytes).toBe(0)
      expect(retainedDirAfterFirst).toBe(true)
      expect(retainedLedgerAtAfterFirst).toBe(123)
      expect(retainedProjcacheAfterFirst).toEqual(['session-dirproof'])
      expect(second.results).toEqual([{ id: 'session-dirproof', status: 'ok' }])
      expect(second.freedBytes).toBe(64)
      expect(existsSync(dir)).toBe(false)
      expect(service.ledgerSnapshot().entries['session-dirproof']).toBeUndefined()
      expect(projcacheSessionKeys(host.home)).toEqual([])
      expect(fake.activeIds.size).toBe(0)
    } finally {
      service.stop()
    }
  })

  it('operator keeps rdb rows, ledger, and reservations consistent when an rdb delete fails and succeeds on retry', async () => {
    // Given an rdb-backed archived session whose t_sessions row is protected by a failing trigger on first attempt
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-rdb-retry', updatedAt: 10 }],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-rdb-retry'] }],
      archivedSessionIds: ['session-rdb-retry'],
    })
    const dbPath = createSessionRdb(host.home, ['session-rdb-retry'])
    const db = new DatabaseSync(dbPath)
    try {
      db.exec("create trigger rdb_guard before delete on t_sessions begin select raise(abort, 'rdb trigger refused delete'); end")
    } finally {
      db.close()
    }
    await seedLedger(host, { 'session-rdb-retry': { archivedAt: 321, source: 'manual' } })
    const fake = makeFakePersistence({})
    const service = await persistenceService(host, fake.face)
    try {
      // When the first delete hits the trigger and the second runs after dropping the trigger
      const first = await service.deleteSessions(['session-rdb-retry'])
      const rowStillThereAfterFirst = hasRdbSession(dbPath, 'session-rdb-retry')
      const ledgerAfterFirst = service.ledgerSnapshot().entries['session-rdb-retry']?.archivedAt
      const dbCleanup = new DatabaseSync(dbPath)
      try {
        dbCleanup.exec('drop trigger rdb_guard')
      } finally {
        dbCleanup.close()
      }
      const second = await service.deleteSessions(['session-rdb-retry'])

      // Then the first failed without reservation and kept row and ledger while the retry removed the rdb row and ledger entry
      expect(first.results[0]).toMatchObject({ id: 'session-rdb-retry', status: 'failed', reason: 'error' })
      expect(rowStillThereAfterFirst).toBe(true)
      expect(ledgerAfterFirst).toBe(321)
      expect(fake.reservedIds).toEqual([])
      expect(second.results).toEqual([{ id: 'session-rdb-retry', status: 'ok' }])
      expect(hasRdbSession(dbPath, 'session-rdb-retry')).toBe(false)
      expect(service.ledgerSnapshot().entries['session-rdb-retry']).toBeUndefined()
    } finally {
      service.stop()
    }
  })

  it('operator refuses a feed-listed target with no directory and no rdb row before any unarchive or reservation', async () => {
    // Given an archived feed-listed session with neither a session directory nor an rdb row plus an independent jsonl session
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-ghost', updatedAt: 20 }, { sessionId: 'session-real', updatedAt: 10 }],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-ghost', 'session-real'] }],
      archivedSessionIds: ['session-ghost', 'session-real'],
    })
    const dirReal = writeSessionDir(host, 'session-real')
    await seedLedger(host, {
      'session-ghost': { archivedAt: 55, source: 'manual' },
      'session-real': { archivedAt: 56, source: 'manual' },
    })
    const fake = makeFakePersistence({ 'session-real': dirReal })
    const service = await persistenceService(host, fake.face)
    try {
      // When both sessions are requested for physical deletion
      const response = await service.deleteSessions(['session-ghost', 'session-real'])
      const byId = new Map(response.results.map(entry => [entry.id, entry]))

      // Then the storage-less non-no-data target failed unreadable without unarchive and the independent session was deleted
      expect(byId.get('session-ghost')).toMatchObject({ id: 'session-ghost', status: 'failed', reason: 'unreadable' })
      expect(byId.get('session-ghost')?.detail).toBe('no session storage found')
      expect(byId.get('session-real')).toEqual({ id: 'session-real', status: 'ok' })
      expect(fake.reservedIds).toEqual(['session-real'])
      expect(existsSync(dirReal)).toBe(false)
      expect(host.registry.archivedSessionIds).toEqual(['session-ghost'])
      expect(host.registry.workspaces[0]?.sessionIds).toEqual(['session-ghost'])
      expect(service.ledgerSnapshot().entries['session-ghost']?.archivedAt).toBe(55)
      expect(service.ledgerSnapshot().entries['session-real']).toBeUndefined()
    } finally {
      service.stop()
    }
  })

  it('operator refuses a three-generation family containing official SQLite whole before reserving while deleting independent families', async () => {
    // Given GP(jsonl) -> P(official sqlite marker) -> C(jsonl) plus an unrelated jsonl session, all archived
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-gp', updatedAt: 40 },
        { sessionId: 'session-p', updatedAt: 30, parentSessionId: 'session-gp' },
        { sessionId: 'session-c', updatedAt: 20, parentSessionId: 'session-p' },
        { sessionId: 'session-free', updatedAt: 10 },
      ],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-gp', 'session-p', 'session-c', 'session-free'] }],
      archivedSessionIds: ['session-gp', 'session-p', 'session-c', 'session-free'],
    })
    const dirGp = writeSessionDir(host, 'session-gp')
    const dirC = writeSessionDir(host, 'session-c')
    const dirFree = writeSessionDir(host, 'session-free')
    const segmentsDir = join(host.home, 'sessions', '.segments')
    mkdirSync(segmentsDir, { recursive: true })
    const markerHash = createHash('sha256').update('session-p').digest('hex')
    writeFileSync(join(segmentsDir, `${markerHash}.json`), JSON.stringify({ id: 'session-p' }))
    await seedLedger(host, {
      'session-gp': { archivedAt: 100, source: 'manual' },
      'session-p': { archivedAt: 101, source: 'manual' },
      'session-c': { archivedAt: 102, source: 'manual' },
      'session-free': { archivedAt: 103, source: 'manual' },
    })
    const fake = makeFakePersistence({ 'session-gp': dirGp, 'session-c': dirC, 'session-free': dirFree })
    const service = await persistenceService(host, fake.face)
    try {
      // When deleting from the grandparent cascades across the official SQLite middle member while also selecting session-free
      const response = await service.deleteSessions(['session-gp', 'session-free'])
      const byId = new Map(response.results.map(entry => [entry.id, entry]))

      // Then GP, P, and C all failed missing-seam with zero reservations and untouched metadata, while session-free was deleted alone
      for (const id of ['session-gp', 'session-p', 'session-c']) {
        expect(byId.get(id)).toMatchObject({ id, status: 'failed', reason: 'missing-seam' })
      }
      expect(byId.get('session-free')).toEqual({ id: 'session-free', status: 'ok' })
      expect(fake.reservedIds).toEqual(['session-free'])
      expect(fake.deletedIds).toEqual(['session-free'])
      expect(response.freedBytes).toBe(64)
      expect(existsSync(dirGp)).toBe(true)
      expect(existsSync(dirC)).toBe(true)
      expect(existsSync(dirFree)).toBe(false)
      expect(host.registry.archivedSessionIds.slice().sort()).toEqual(['session-c', 'session-gp', 'session-p'])
      expect(host.registry.workspaces[0]?.sessionIds.slice().sort()).toEqual(['session-c', 'session-gp', 'session-p'])
      expect(service.ledgerSnapshot().entries['session-gp']?.archivedAt).toBe(100)
      expect(service.ledgerSnapshot().entries['session-p']?.archivedAt).toBe(101)
      expect(service.ledgerSnapshot().entries['session-c']?.archivedAt).toBe(102)
      expect(service.ledgerSnapshot().entries['session-free']).toBeUndefined()
    } finally {
      service.stop()
    }
  })

  it('operator rolls back grandparent and parent reservations in reverse when a three-generation chain grandchild is write-locked', async () => {
    // Given GP(jsonl) -> P(jsonl) -> C(jsonl, write-locked) and an independent idle session, all archived
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-gp', updatedAt: 40 },
        { sessionId: 'session-p', updatedAt: 30, parentSessionId: 'session-gp' },
        { sessionId: 'session-c', updatedAt: 20, parentSessionId: 'session-p' },
        { sessionId: 'session-free', updatedAt: 10 },
      ],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-gp', 'session-p', 'session-c', 'session-free'] }],
      archivedSessionIds: ['session-gp', 'session-p', 'session-c', 'session-free'],
    })
    const dirGp = writeSessionDir(host, 'session-gp')
    const dirP = writeSessionDir(host, 'session-p')
    const dirC = writeSessionDir(host, 'session-c')
    const dirFree = writeSessionDir(host, 'session-free')
    await seedLedger(host, {
      'session-gp': { archivedAt: 100, source: 'manual' },
      'session-p': { archivedAt: 101, source: 'manual' },
      'session-c': { archivedAt: 102, source: 'manual' },
      'session-free': { archivedAt: 103, source: 'manual' },
    })
    const fake = makeFakePersistence(
      { 'session-gp': dirGp, 'session-p': dirP, 'session-c': dirC, 'session-free': dirFree },
      { lockOwnedIds: ['session-c'] },
    )
    const service = await persistenceService(host, fake.face)
    try {
      // When deleting from the grandparent cascades to the write-locked grandchild and also selects session-free
      const response = await service.deleteSessions(['session-gp', 'session-free'])
      const byId = new Map(response.results.map(entry => [entry.id, entry]))

      // Then the whole three-generation chain failed busy with parent and grandparent released in reverse, and only session-free deleted
      for (const id of ['session-gp', 'session-p', 'session-c']) {
        expect(byId.get(id)).toMatchObject({ id, status: 'failed', reason: 'busy' })
        expect(byId.get(id)?.detail).toContain('write lock')
      }
      expect(byId.get('session-free')).toEqual({ id: 'session-free', status: 'ok' })
      expect(fake.deletedIds).toEqual(['session-free'])
      expect(fake.releasedIds).toEqual(['session-p', 'session-gp'])
      expect(fake.activeIds.size).toBe(0)
      expect(existsSync(dirGp)).toBe(true)
      expect(existsSync(dirP)).toBe(true)
      expect(existsSync(dirC)).toBe(true)
      expect(existsSync(dirFree)).toBe(false)
      expect(host.registry.archivedSessionIds.slice().sort()).toEqual(['session-c', 'session-gp', 'session-p'])
      expect(host.registry.workspaces[0]?.sessionIds.slice().sort()).toEqual(['session-c', 'session-gp', 'session-p'])
      expect(service.ledgerSnapshot().entries['session-gp']?.archivedAt).toBe(100)
      expect(service.ledgerSnapshot().entries['session-p']?.archivedAt).toBe(101)
      expect(service.ledgerSnapshot().entries['session-c']?.archivedAt).toBe(102)
      expect(service.ledgerSnapshot().entries['session-free']).toBeUndefined()
    } finally {
      service.stop()
    }
  })
})

describe('operation lock', () => {
  it('rejects concurrent mutating operations with BusyError', async () => {
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-a', updatedAt: 1 }, { sessionId: 'session-b', updatedAt: 2 }],
      persistedIds: ['session-a', 'session-b'],
    })
    const service = await settledService(host)
    const first = service.archive(['session-a'], 'manual')
    await expect(service.archive(['session-b'], 'manual')).rejects.toBeInstanceOf(BusyError)
    await first
    const second = await service.archive(['session-b'], 'manual')
    expect(second.results).toEqual([{ id: 'session-b', status: 'ok' }])
  })
})

describe('automatic cycles', () => {
  const DAY = 86_400_000

  it('user auto-archives mixed native IDs without touching protected sessions or resetting archive times', async () => {
    // Given: stale sessions use both harness ID spellings, with protected peers.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-03T04:00:00Z'))
    const bare = '550e8400-e29b-41d4-a716-446655440000'
    const canonical = `session-${bare}`
    const host = createFakeHost({
      feedItems: [
        { sessionId: bare, updatedAt: Date.now() - 40 * DAY },
        { sessionId: 'session-stale', updatedAt: Date.now() - 40 * DAY },
        { sessionId: 'session-running', updatedAt: Date.now() - 40 * DAY, running: true },
        { sessionId: 'session-current', updatedAt: Date.now() - 40 * DAY },
      ],
      persistedIds: [bare, 'session-stale', 'session-running', 'session-current'],
    })
    const service = await settledService(host, { autoArchiveEnabled: true, autoArchiveDays: 7 })
    try {
      // When: the user runs automatic archiving twice.
      const first = await service.runAutoCycle('archive', 'session-current')
      const archivedAt = service.ledgerSnapshot().entries[canonical]?.archivedAt
      vi.setSystemTime(new Date('2026-10-04T04:00:00Z'))
      const second = await service.runAutoCycle('archive', 'session-current')

      // Then: native IDs are archived, canonical ledger keys remain stable, and protected peers survive.
      expect(first).toMatchObject({ total: 2, ok: 2, skipped: 0, failed: 0 })
      expect(first.entries).toEqual([])
      expect(host.registry.archivedSessionIds.sort()).toEqual([bare, 'session-stale'].sort())
      expect(service.ledgerSnapshot().entries[canonical]).toEqual({ archivedAt, source: 'auto' })
      expect(archivedAt).toBe(new Date('2026-10-03T04:00:00Z').getTime())
      expect(service.ledgerSnapshot().entries[bare]).toBeUndefined()
      expect(second).toMatchObject({ total: 0, ok: 0, failed: 0 })
    } finally {
      service.stop()
      vi.useRealTimers()
    }
  })

  it('auto-archives by last activity and skips running/current sessions', async () => {
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-stale', updatedAt: Date.now() - 40 * DAY },
        { sessionId: 'session-run', updatedAt: Date.now() - 40 * DAY, running: true },
        { sessionId: 'session-fresh', updatedAt: Date.now() - 1 * DAY },
      ],
      persistedIds: ['session-stale', 'session-run', 'session-fresh'],
    })
    const service = await settledService(host, { autoArchiveEnabled: true, autoArchiveDays: 30 })
    const stats = await service.runAutoCycle('archive', 'session-fresh')
    expect(stats.ok).toBe(1)
    expect(host.registry.archivedSessionIds).toEqual(['session-stale'])
    expect(service.ledgerSnapshot().entries['session-stale']?.source).toBe('auto')
  })

  it('user keeps a pinned idle session out of automatic archiving', async () => {
    // Given one pinned and one unpinned idle session
    const now = Date.now()
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-pinned', updatedAt: now - 50 * DAY },
        { sessionId: 'session-idle', updatedAt: now - 40 * DAY },
      ],
      persistedIds: ['session-pinned', 'session-idle'],
      pinnedSessionIds: ['session-pinned'],
    })
    const service = await settledService(host, { autoArchiveEnabled: true, autoArchiveDays: 7 })

    // When the automatic preview and archive cycle run
    const preview = await service.autoPreview()
    const stats = await service.runAutoCycle('archive')

    // Then only the unpinned peer is archived and the pin survives
    expect(preview.archiveCandidates.map((entry) => entry.id)).toEqual(['session-idle'])
    expect(stats).toMatchObject({ total: 1, ok: 1, skipped: 0, failed: 0 })
    expect(host.registry.archivedSessionIds).toEqual(['session-idle'])
    expect(host.registry.pinnedSessionIds).toEqual(['session-pinned'])
    expect(service.ledgerSnapshot().entries['session-pinned']).toBeUndefined()
    expect(service.ledgerSnapshot().entries['session-idle']?.source).toBe('auto')
  })

  it('user keeps a session pinned before its automatic archive write', async () => {
    // Given two idle sessions and a registry that pins the second before archiving the first
    const now = Date.now()
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-first', updatedAt: now - 50 * DAY },
        { sessionId: 'session-second', updatedAt: now - 40 * DAY },
      ],
      persistedIds: ['session-first', 'session-second'],
      beforeArchiveSession: (id, state) => {
        if (id === 'session-first') state.pinnedSessionIds = ['session-second']
      },
    })
    const service = await settledService(host, { autoArchiveEnabled: true, autoArchiveDays: 7 })

    // When the automatic archive cycle runs
    const stats = await service.runAutoCycle('archive')

    // Then the newly pinned target is skipped without a ledger entry
    expect(stats).toMatchObject({ total: 2, ok: 1, skipped: 1, failed: 0 })
    expect(stats.entries).toEqual([{ id: 'session-second', status: 'skipped', reason: 'pinned' }])
    expect(host.registry.archivedSessionIds).toEqual(['session-first'])
    expect(host.registry.pinnedSessionIds).toEqual(['session-second'])
    expect(service.ledgerSnapshot().entries['session-second']).toBeUndefined()
  })

  it('operator gets a failed cycle when the pin set cannot be read', async () => {
    // Given an idle session and a registry whose pin getter fails
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-stale', updatedAt: Date.now() - 40 * DAY }],
      persistedIds: ['session-stale'],
    })
    Object.defineProperty(host.registry, 'pinnedSessionIds', {
      get() {
        throw new Error('workspace pin state unavailable')
      },
    })
    const service = await settledService(host, { autoArchiveEnabled: true, autoArchiveDays: 7 })

    // When the automatic preview and archive cycle run
    const preview = await service.autoPreview()
    const stats = await service.runAutoCycle('archive')

    // Then no candidate is offered and nothing is archived
    expect(preview.archiveCandidates).toEqual([])
    expect(stats).toMatchObject({ total: 0, ok: 0, skipped: 0, failed: 1 })
    expect(host.registry.archivedSessionIds).toEqual([])
  })

  it('operator gets a failed cycle when the workspace registry has no pin seam', async () => {
    // Given an idle session and a registry without the authoritative pin seam
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-stale', updatedAt: Date.now() - 40 * DAY }],
      persistedIds: ['session-stale'],
    })
    delete (host.registry as unknown as { pinnedSessionIds?: string[] }).pinnedSessionIds
    const service = await settledService(host, { autoArchiveEnabled: true, autoArchiveDays: 7 })

    // When the automatic preview and archive cycle run
    const preview = await service.autoPreview()
    const stats = await service.runAutoCycle('archive')

    // Then no candidate is offered and nothing is archived
    expect(preview.archiveCandidates).toEqual([])
    expect(stats).toMatchObject({ total: 0, ok: 0, skipped: 0, failed: 1 })
    expect(host.registry.archivedSessionIds).toEqual([])
  })

  it('user keeps a pinned session through the public automatic archive entry', async () => {
    // Given a pinned idle session
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-pinned', updatedAt: Date.now() - 40 * DAY }],
      persistedIds: ['session-pinned'],
      pinnedSessionIds: ['session-pinned'],
    })
    const service = await settledService(host, { autoArchiveEnabled: true, autoArchiveDays: 7 })

    // When the public archive entry is called with the automatic source
    const response = await service.archive(['session-pinned'], 'auto')

    // Then the same pin guard skips the target without changing archive or pin state
    expect(response.results).toEqual([{ id: 'session-pinned', status: 'skipped', reason: 'pinned' }])
    expect(host.registry.archivedSessionIds).toEqual([])
    expect(host.registry.pinnedSessionIds).toEqual(['session-pinned'])
    expect(service.ledgerSnapshot().entries['session-pinned']).toBeUndefined()
  })

  it('operator gets a failed public automatic archive when the pin seam is missing', async () => {
    // Given an idle session and a registry without the authoritative pin seam
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-stale', updatedAt: Date.now() - 40 * DAY }],
      persistedIds: ['session-stale'],
    })
    delete (host.registry as unknown as { pinnedSessionIds?: string[] }).pinnedSessionIds
    const service = await settledService(host, { autoArchiveEnabled: true, autoArchiveDays: 7 })

    // When the public archive entry is called with the automatic source
    const response = await service.archive(['session-stale'], 'auto')

    // Then the shared guard fails closed without archiving
    expect(response.results).toEqual([{
      id: 'session-stale',
      status: 'failed',
      reason: 'error',
      detail: 'workspace pin state unavailable',
    }])
    expect(host.registry.archivedSessionIds).toEqual([])
    expect(service.ledgerSnapshot().entries['session-stale']).toBeUndefined()
  })

  it('auto-deletes only expired known-time archives and never a session archived in the same cycle', async () => {
    const now = Date.now()
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-expired', updatedAt: now - 10 * DAY },
        { sessionId: 'session-justarchived', updatedAt: now - 10 * DAY },
        { sessionId: 'session-unknown', updatedAt: now - 10 * DAY },
      ],
      persistedIds: ['session-expired', 'session-justarchived', 'session-unknown'],
      archivedSessionIds: ['session-expired', 'session-justarchived', 'session-unknown'],
    })
    const dir = writeSessionDir(host, 'session-expired')
    writeSessionDir(host, 'session-justarchived')
    await seedLedger(host, {
      'session-expired': { archivedAt: now - 10 * DAY, source: 'manual' },
      'session-justarchived': { archivedAt: now, source: 'auto' },
    })
    const service = await settledService(host, { autoDeleteEnabled: true, autoDeleteDays: 7 })

    const stats = await service.runAutoCycle('delete')
    expect(stats.ok).toBe(1)
    expect(existsSync(dir)).toBe(false)
    expect(host.registry.archivedSessionIds.sort()).toEqual(['session-justarchived', 'session-unknown'])
  })

  it('preview counts candidates without modifying anything', async () => {
    const now = Date.now()
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-stale', updatedAt: now - 40 * DAY }],
      persistedIds: ['session-stale'],
    })
    const service = await settledService(host, { autoArchiveEnabled: true, autoArchiveDays: 30, autoDeleteEnabled: true })
    const preview = await service.autoPreview()
    expect(preview.archiveCandidates.map((entry) => entry.id)).toEqual(['session-stale'])
    expect(preview.deleteCandidates).toEqual([])
    expect(host.registry.archivedSessionIds).toEqual([])
  })

  it('auto-delete honors family protection', async () => {
    const now = Date.now()
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-p', updatedAt: now - 10 * DAY },
        { sessionId: 'session-c', updatedAt: now - 10 * DAY, parentSessionId: 'session-p', running: true },
      ],
      persistedIds: ['session-p', 'session-c'],
      archivedSessionIds: ['session-p'],
    })
    writeSessionDir(host, 'session-p')
    await seedLedger(host, { 'session-p': { archivedAt: now - 10 * DAY, source: 'manual' } })
    const service = await settledService(host, { autoDeleteEnabled: true, autoDeleteDays: 7 })
    const stats = await service.runAutoCycle('delete')
    expect(stats.ok).toBe(0)
    expect(stats.skipped).toBeGreaterThanOrEqual(2)
  })
})

describe('preview', () => {
  it('returns basic info plus a tolerant message excerpt and survives inspect failures', async () => {
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-a', updatedAt: 777, cwd: '/x' }, { sessionId: 'session-broken', updatedAt: 1 }],
      persistedIds: ['session-a', 'session-broken'],
      brokenIds: ['session-broken'],
    })
    writeSessionDir(host, 'session-a', 256)
    const service = await settledService(host)
    const preview = await service.preview('session-a')
    expect(preview.id).toBe('session-a')
    expect(preview.messageCount).toBe(2)
    expect(preview.excerpt).toEqual([
      { role: 'user', text: 'hello' },
      { role: 'assistant', text: 'world' },
    ])
    const broken = await service.preview('session-broken')
    expect(broken.messageCount).toBe(0)
    await expect(service.preview('session-missing')).rejects.toThrow('session not found')
  })
})

describe('observed-archive backfill', () => {
  function ledgerOnDisk(host: FakeHost): string | undefined {
    const path = join(host.home, 'dsh-session-archive', 'archive-ledger.json')
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined
  }

  it('operator with the switch off gets no ledger write for an archive this plugin did not make', async () => {
    // Given an archived session the sidebar archived, so the ledger has no entry, and the backfill switch off
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-sidebar', updatedAt: 1 }],
      persistedIds: ['session-sidebar'],
      archivedSessionIds: ['session-sidebar'],
    })
    const service = await settledService(host, { autoDeleteEnabled: true, autoDeleteDays: 7, recordManualArchive: false })
    const before = service.ledgerSnapshot().entries

    // When a delete cycle runs
    const stats = await service.runAutoCycle('delete')

    // Then nothing was recorded and no ledger file was created at all
    expect(service.ledgerSnapshot().entries).toEqual(before)
    expect(service.ledgerSnapshot().entries['session-sidebar']).toBeUndefined()
    expect(ledgerOnDisk(host)).toBeUndefined()
    expect(stats.total).toBe(0)
  })

  it('operator with the switch on gets the archive recorded as observed, at the moment of observation', async () => {
    // Given an archived session with no ledger entry and the backfill switch on, observed at a pinned instant
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-sidebar', updatedAt: 1 }],
      persistedIds: ['session-sidebar'],
      archivedSessionIds: ['session-sidebar'],
    })
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-03T04:00:00Z'))
    try {
      const service = await settledService(host, { autoDeleteEnabled: true, autoDeleteDays: 7, recordManualArchive: true })

      // When a delete cycle runs
      await service.runAutoCycle('delete')

      // Then the ledger holds one observed entry timed at the observation instant, not at a file timestamp
      expect(service.ledgerSnapshot().entries['session-sidebar']).toEqual({
        archivedAt: new Date('2026-10-03T04:00:00Z').getTime(),
        source: 'observed',
      })
      const onDisk = JSON.parse(ledgerOnDisk(host) ?? '{}')
      expect(onDisk.entries['session-sidebar']).toEqual({ archivedAt: new Date('2026-10-03T04:00:00Z').getTime(), source: 'observed' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('operator turning the switch on does not delete a session in the cycle that backfills it', async () => {
    // Given an overdue archive with no ledger entry and a retention far shorter than its age
    const now = Date.now()
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-sidebar', updatedAt: now - 400 * 86_400_000 }],
      persistedIds: ['session-sidebar'],
      archivedSessionIds: ['session-sidebar'],
    })
    const dir = writeSessionDir(host, 'session-sidebar')
    const service = await settledService(host, { autoDeleteEnabled: true, autoDeleteDays: 1, recordManualArchive: true })

    // When the delete cycle runs, then a second one runs right after
    const first = await service.runAutoCycle('delete')
    const second = await service.runAutoCycle('delete')

    // Then the cycle backfilled the archive time and deleted nothing
    expect(service.ledgerSnapshot().entries['session-sidebar']?.source).toBe('observed')
    expect(first).toMatchObject({ total: 0, ok: 0, skipped: 0, failed: 0 })
    expect(first.entries).toEqual([])
    expect(host.registry.archivedSessionIds).toEqual(['session-sidebar'])
    expect(existsSync(dir)).toBe(true)
    expect(second.ok).toBe(0)
    expect(existsSync(dir)).toBe(true)
  })

  it('operator with the switch on never backfills a row whose session data could not be read', async () => {
    // Given three sidebar-archived sessions with no ledger entry: one the feed lists
    // normally, one the feed cannot see, and one with no storage at all
    const now = Date.now()
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-readable', updatedAt: now - 30 * 86_400_000 }],
      persistedIds: ['session-readable', 'session-unreadable', 'session-nodata'],
      archivedSessionIds: ['session-readable', 'session-unreadable', 'session-nodata'],
    })
    const readableDir = writeSessionDir(host, 'session-readable')
    writeSessionDir(host, 'session-unreadable')
    const service = await settledService(host, { autoDeleteEnabled: true, autoDeleteDays: 1, recordManualArchive: true })
    const byId = new Map((await service.inventory()).rows.map((row) => [row.id, row]))
    expect(byId.get('session-unreadable')?.issues).toContain('unreadable')
    expect(byId.get('session-nodata')?.issues).toContain('no-data')

    // When the user previews and then runs the delete cycle
    const preview = await service.autoPreview()
    const stats = await service.runAutoCycle('delete')

    // Then neither unreadable row was projected into the delete candidates
    expect(preview.deleteCandidates).toEqual([])
    expect(stats.ok).toBe(0)
    expect(service.ledgerSnapshot().entries['session-unreadable']).toBeUndefined()
    expect(service.ledgerSnapshot().entries['session-nodata']).toBeUndefined()
    expect(host.registry.archivedSessionIds.sort()).toEqual(['session-nodata', 'session-readable', 'session-unreadable'])
    expect(existsSync(readableDir)).toBe(true)
    expect(service.ledgerSnapshot().entries['session-readable']?.source).toBe('observed')
  })

  it('operator previewing sees the backfill effect without any ledger write', async () => {
    // Given an overdue no-entry archive whose overdue age only shows once a time is recorded
    const now = Date.now()
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-overdue', updatedAt: now - 20 * 86_400_000 },
        { sessionId: 'session-fresh', updatedAt: now - 20 * 86_400_000 },
      ],
      persistedIds: ['session-overdue', 'session-fresh'],
      archivedSessionIds: ['session-overdue', 'session-fresh'],
    })
    host.ledger.entries['session-fresh'] = { archivedAt: now, source: 'manual' }
    const service = await settledService(host, { autoDeleteEnabled: true, autoDeleteDays: 7, recordManualArchive: true })

    // When the user previews with the switch on
    const withSwitch = await service.autoPreview()

    // Then the preview writes nothing, yet the projected time is what the next cycle will use
    expect(service.ledgerSnapshot().entries['session-overdue']).toBeUndefined()
    expect(ledgerOnDisk(host)).toBeUndefined()
    expect(withSwitch.deleteCandidates.map((entry) => entry.id)).toEqual([])
  })

  it('operator with the switch off previews the historical behaviour, where an unknown time never counts', async () => {
    // Given an overdue no-entry archive observed with the backfill switch off
    const now = Date.now()
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-overdue', updatedAt: now - 20 * 86_400_000 }],
      persistedIds: ['session-overdue'],
      archivedSessionIds: ['session-overdue'],
    })
    const service = await settledService(host, { autoDeleteEnabled: true, autoDeleteDays: 7, recordManualArchive: false })

    // When the user previews and then runs the cycle
    const preview = await service.autoPreview()
    const stats = await service.runAutoCycle('delete')

    // Then no candidate is projected and no entry appears, exactly as before the switch existed
    expect(preview.deleteCandidates).toEqual([])
    expect(stats.total).toBe(0)
    expect(service.ledgerSnapshot().entries['session-overdue']).toBeUndefined()
  })

  it('operator only backfilling and not auto-deleting still sees the recorded time after a scheduler tick', async () => {
    // Given a deployment that enables the backfill alone, with one sidebar-archived session
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-sidebar', updatedAt: 1 }],
      persistedIds: ['session-sidebar'],
      archivedSessionIds: ['session-sidebar'],
    })
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-03T04:00:00Z'))
    try {
      const service = await settledService(host, { recordManualArchive: true })

      // When the scheduler reaches its first check (the default 60 minute cadence)
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      await vi.waitFor(() => {
        expect(service.ledgerSnapshot().entries['session-sidebar']?.source).toBe('observed')
      })

      // Then the backfill ran on its own, from its own lock acquisition, timed at the check
      expect(service.ledgerSnapshot().entries['session-sidebar']).toEqual({
        archivedAt: new Date('2026-10-03T05:00:00Z').getTime(),
        source: 'observed',
      })
      const inventory = await service.inventory()
      const row = inventory.rows.find((entry) => entry.id === 'session-sidebar')
      expect(row?.archivedAtSource).toBe('observed')
      service.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('operator sees ledger entries removed when workspace/session-deleted reports externally deleted sessions', async () => {
    // Given an archive ledger tracking two sessions, one deleted externally and one retained
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-keep', updatedAt: 10 }],
      persistedIds: ['session-keep'],
      archivedSessionIds: ['session-keep'],
    })
    await seedLedger(host, {
      'session-gone': { archivedAt: 100, source: 'manual' },
      'session-keep': { archivedAt: 200, source: 'manual' },
    })
    const service = await settledService(host)
    try {
      // When workspace/session-deleted notifies the service about session-gone
      const removed = await service.handleExternalSessionsDeleted(['session-gone', 'session-missing'])

      // Then only session-gone is removed from the ledger while session-keep remains
      expect(removed).toBe(1)
      expect(service.ledgerSnapshot().entries['session-gone']).toBeUndefined()
      expect(service.ledgerSnapshot().entries['session-keep']?.archivedAt).toBe(200)
      const persisted = JSON.parse(readFileSync(join(host.home, 'dsh-session-archive', 'archive-ledger.json'), 'utf8')) as { entries: Record<string, unknown> }
      expect(Object.keys(persisted.entries)).toEqual(['session-keep'])
    } finally {
      service.stop()
    }
  })
})
