// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ArchiveService, BusyError, PlanMismatchError } from '../src/host/janitor.ts'
import { writeJsonAtomic } from '../src/host/ledger.ts'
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
    expect(service.ledgerSnapshot().entries['session-a']?.source).toBe('auto')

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

describe('active session archive refusal', () => {
  it('user manually archiving an active session leaves it unarchived, unstopped, and without a ledger entry', async () => {
    // Given a session that looks idle in the feed but reports active work to the host activity waterfall
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-active', updatedAt: 10, running: false }],
      persistedIds: ['session-active'],
      activeSessionIds: ['session-active'],
    })
    const service = await settledService(host)

    // When the user manually archives it
    const response = await service.archive(['session-active'], 'manual')

    // Then upstream refuses before writing or stopping, and the plugin writes no archive time
    expect(response.results).toEqual([{
      id: 'session-active',
      status: 'failed',
      reason: 'error',
      detail: 'session "session-active" is active and cannot be archived',
    }])
    expect(host.registry.archivedSessionIds).toEqual([])
    expect(host.registry.stoppedSessionIds).toEqual([])
    expect(host.registry.archiveCalls).toEqual([{ id: 'session-active', stopActivity: undefined }])
    expect(service.ledgerSnapshot().entries).toEqual({})
    const onDisk = JSON.parse(readFileSync(join(host.home, 'dsh-session-archive', 'archive-ledger.json'), 'utf8')) as { entries: Record<string, unknown> }
    expect(onDisk.entries).toEqual({})
  })

  it('user running an automatic archive cycle never stops a session that host providers still report active', async () => {
    // Given a stale session that is absent from the live store and not flagged running in the feed, but active to providers
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-stale-active', updatedAt: Date.now() - 40 * 86_400_000, running: false }],
      persistedIds: ['session-stale-active'],
      activeSessionIds: ['session-stale-active'],
    })
    const service = await settledService(host, { autoArchiveEnabled: true, autoArchiveDays: 7 })

    // When the automatic archive cycle runs
    const stats = await service.runAutoCycle('archive')

    // Then the host's activity check refuses the write and no stop is dispatched
    expect(stats).toMatchObject({ total: 1, ok: 0, skipped: 0, failed: 1 })
    expect(stats.entries).toEqual([{
      id: 'session-stale-active',
      status: 'failed',
      reason: 'error',
      detail: 'session "session-stale-active" is active and cannot be archived',
    }])
    expect(host.registry.archivedSessionIds).toEqual([])
    expect(host.registry.stoppedSessionIds).toEqual([])
    expect(host.registry.archiveCalls).toEqual([{ id: 'session-stale-active', stopActivity: undefined }])
    expect(service.ledgerSnapshot().entries['session-stale-active']).toBeUndefined()
  })
})

describe('physical delete', () => {
  it('user physically deleting an archived session removes storage, archive marker, workspace row, projcache entry, and ledger entry', async () => {
    // Given an archived session with a directory, workspace membership, projcache row, and ledger entry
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

    // When the user physically deletes it
    const response = await service.deleteSessions(['session-del'], { expectedTotal: 1 })

    // Then native deletion removed host-owned state and the plugin cleaned its ledger
    expect(response.results).toEqual([{ id: 'session-del', status: 'ok' }])
    expect(response.freedBytes).toBe(64)
    expect(existsSync(dir)).toBe(false)
    expect(host.registry.deleteSessionCalls).toEqual(['session-del'])
    expect(host.registry.archivedSessionIds).toEqual([])
    expect(host.registry.workspaces[0]?.sessionIds).toEqual([])
    const projcache = JSON.parse(readFileSync(join(host.home, 'storages', 'session_projcache.json'), 'utf8'))
    expect(projcache.tables.sessions['session-del']).toBeUndefined()
    expect(service.ledgerSnapshot().entries['session-del']).toBeUndefined()
  })

  it('user deleting a parent cascades to its sub-sessions through one native root deletion', async () => {
    // Given a parent and child session with directories on disk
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

    // When the parent is deleted
    const response = await service.deleteSessions(['session-p'])

    // Then only the family root goes to workspaceRegistry.deleteSession and both sessions are removed
    expect(host.registry.deleteSessionCalls).toEqual(['session-p'])
    expect(response.results.map((entry) => [entry.id, entry.status]).sort()).toEqual([
      ['session-c', 'ok'],
      ['session-p', 'ok'],
    ])
    expect(existsSync(parentDir)).toBe(false)
    expect(existsSync(childDir)).toBe(false)
  })

  it('user deleting running and idle sessions skips the running one and deletes the idle one', async () => {
    // Given one running session and one idle session
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-run', updatedAt: 10, running: true }, { sessionId: 'session-ok', updatedAt: 9 }],
      persistedIds: ['session-run', 'session-ok'],
    })
    const dirRun = writeSessionDir(host, 'session-run')
    const dirOk = writeSessionDir(host, 'session-ok')
    const service = await settledService(host)

    // When both are requested for deletion
    const response = await service.deleteSessions(['session-run', 'session-ok'])
    const byId = new Map(response.results.map((entry) => [entry.id, entry]))

    // Then the running session is skipped and never sent to native deletion while the idle one is deleted
    expect(byId.get('session-run')).toMatchObject({ status: 'skipped', reason: 'running' })
    expect(byId.get('session-ok')).toEqual({ id: 'session-ok', status: 'ok' })
    expect(host.registry.deleteSessionCalls).toEqual(['session-ok'])
    expect(existsSync(dirRun)).toBe(true)
    expect(existsSync(dirOk)).toBe(false)
  })

  it('user deleting the current session skips it without calling native deletion', async () => {
    // Given the client-declared current session
    const host = createFakeHost({ feedItems: [{ sessionId: 'session-cur', updatedAt: 10 }], persistedIds: ['session-cur'] })
    writeSessionDir(host, 'session-cur')
    const service = await settledService(host)

    // When it is requested for deletion as currentSessionId
    const response = await service.deleteSessions(['session-cur'], { currentSessionId: 'session-cur' })

    // Then it is skipped as current and native deletion is never invoked
    expect(response.results).toEqual([{ id: 'session-cur', status: 'skipped', reason: 'current' }])
    expect(host.registry.deleteSessionCalls).toEqual([])
  })

  it('user deleting an attached live session skips it even when the feed shows it idle', async () => {
    // Given a session in the live SessionStore whose feed row reports running: false
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-live', updatedAt: 10, running: false }],
      persistedIds: ['session-live'],
      liveIds: ['session-live'],
    })
    writeSessionDir(host, 'session-live')
    const service = await settledService(host)

    // When it is requested for deletion
    const response = await service.deleteSessions(['session-live'])

    // Then it is skipped as attached and native deletion is never invoked
    expect(response.results).toEqual([{ id: 'session-live', status: 'skipped', reason: 'attached' }])
    expect(host.registry.deleteSessionCalls).toEqual([])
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

    // When a native delete of the in-flight session is stalled inside workspaceRegistry.deleteSession
    let entered = (): void => {}
    const reachedSeam = new Promise<void>((resolve) => { entered = resolve })
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const nativeDelete = host.registry.deleteSession.bind(host.registry)
    host.registry.deleteSession = async (id: string, opts?: { precondition?: () => Promise<boolean> }) => {
      entered()
      await gate
      return nativeDelete(id, opts)
    }
    const deleting = service.deleteSessions(['session-inflight'])
    await reachedSeam
    const during = new Map((await service.inventory()).rows.map((row) => [row.id, row]))

    // Then the served inventory carries exactly those two facts, and nothing on the idle row
    expect(during.get('session-attached')?.hostProtectedReason).toBe('attached')
    expect(during.get('session-inflight')?.hostProtectedReason).toBe('in-flight')
    expect(during.get('session-idle') && 'hostProtectedReason' in during.get('session-idle')!).toBe(false)

    release()
    const deleted = await deleting
    expect(deleted.results).toEqual([{ id: 'session-inflight', status: 'ok' }])
    const after = new Map((await service.inventory()).rows.map((row) => [row.id, row]))
    expect(
      after.get('session-inflight') !== undefined && 'hostProtectedReason' in (after.get('session-inflight') as object),
    ).toBe(false)
    expect(
      after.get('session-idle') !== undefined && 'hostProtectedReason' in (after.get('session-idle') as object),
    ).toBe(false)
  })

  it('user deleting a family with a running descendant skips the whole family without calling native deletion', async () => {
    // Given a parent whose child is running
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

    // When the parent is targeted for deletion
    const response = await service.deleteSessions(['session-p'])

    // Then no family member reaches workspaceRegistry.deleteSession and both stay on disk
    expect(response.results.map((entry) => [entry.id, entry.status, entry.reason]).sort()).toEqual([
      ['session-c', 'skipped', 'family-protected'],
      ['session-p', 'skipped', 'family-protected'],
    ])
    expect(host.registry.deleteSessionCalls).toEqual([])
    expect(existsSync(parentDir)).toBe(true)
    expect(existsSync(childDir)).toBe(true)
  })

  it('user whose confirmed total disagrees with the plan aborts with PlanMismatchError before native deletion', async () => {
    // Given a parent and child whose plan target count is 2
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

    // When the caller confirms only 1 target
    await expect(service.deleteSessions(['session-p'], { expectedTotal: 1 })).rejects.toBeInstanceOf(PlanMismatchError)

    // Then nothing is deleted or unarchived
    expect(host.registry.deleteSessionCalls).toEqual([])
    expect(host.registry.archivedSessionIds).toEqual([])
  })

  it('operator keeps succeeded entries successful when a sibling native deletion fails and retains failed ledger state', async () => {
    // Given two independent archived sessions where the host native delete fails for only session-b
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
    const service = await settledService(host)
    const nativeDelete = host.registry.deleteSession.bind(host.registry)
    host.registry.deleteSession = async (id: string, opts?: { precondition?: () => Promise<boolean> }) => {
      if (id === 'session-b') {
        throw Object.assign(new Error('storage delete failed'), {
          name: 'WorkspaceSessionDeleteFailedError',
          remainingSessionIds: ['session-b'],
        })
      }
      return nativeDelete(id, opts)
    }

    // When both are deleted in one batch
    const response = await service.deleteSessions(['session-a', 'session-b'])
    const byId = new Map(response.results.map((entry) => [entry.id, entry]))

    // Then session-a completes and cleans its ledger while session-b keeps its data and ledger for retry
    expect(byId.get('session-a')).toEqual({ id: 'session-a', status: 'ok' })
    expect(byId.get('session-b')).toMatchObject({ id: 'session-b', status: 'failed', reason: 'error' })
    expect(existsSync(dirA)).toBe(false)
    expect(existsSync(dirB)).toBe(true)
    expect(service.ledgerSnapshot().entries['session-a']).toBeUndefined()
    expect(service.ledgerSnapshot().entries['session-b']).toEqual({ archivedAt: 101, source: 'manual' })
  })

  it('operator passes native id spelling to workspaceRegistry.deleteSession and cleans canonical ledger keys', async () => {
    // Given a session listed by the feed under a bare uuid whose canonical row id carries session-
    const bare = '550e8400-e29b-41d4-a716-446655440000'
    const canonical = `session-${bare}`
    const host = createFakeHost({
      feedItems: [{ sessionId: bare, updatedAt: 10 }],
      persistedIds: [bare],
      archivedSessionIds: [bare],
    })
    const dir = writeSessionDir(host, canonical)
    await seedLedger(host, { [canonical]: { archivedAt: 77, source: 'manual' } })
    const service = await settledService(host)

    // When deleting the canonical session id
    const response = await service.deleteSessions([canonical])

    // Then native deletion received the bare spelling and canonical ledger state is cleaned
    expect(host.registry.deleteSessionCalls).toEqual([bare])
    expect(response.results).toEqual([{ id: canonical, status: 'ok' }])
    expect(existsSync(dir)).toBe(false)
    expect(host.registry.archivedSessionIds).toEqual([])
    expect(service.ledgerSnapshot().entries).toEqual({})
  })

  it('user deleting a no-data orphan residue cleans its archive flag, workspace row, and ledger when the host reports it unknown', async () => {
    // Given a workspace and archive entry with no directory, no feed row, and no persisted row (pure no-data), plus a real session
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-real', updatedAt: 10 }],
      persistedIds: ['session-real'],
      archivedSessionIds: ['session-ghost', 'session-real'],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-ghost', 'session-real'] }],
    })
    const dirReal = writeSessionDir(host, 'session-real')
    await seedLedger(host, {
      'session-ghost': { archivedAt: 55, source: 'manual' },
      'session-real': { archivedAt: 56, source: 'manual' },
    })
    const service = await settledService(host)
    const before = await service.inventory()
    expect(before.rows.find((row) => row.id === 'session-ghost')?.issues).toContain('no-data')
    expect(before.rows.find((row) => row.id === 'session-real')?.issues.includes('no-data')).toBe(false)

    // When both are requested for physical deletion
    const response = await service.deleteSessions(['session-ghost', 'session-real'])
    const byId = new Map(response.results.map((entry) => [entry.id, entry]))

    // Then the unknown no-data orphan is cleaned from archive, workspace rows, and ledger alongside the real session
    expect(byId.get('session-ghost')).toEqual({ id: 'session-ghost', status: 'ok' })
    expect(byId.get('session-real')).toEqual({ id: 'session-real', status: 'ok' })
    expect(host.registry.deleteSessionCalls.slice().sort()).toEqual(['session-ghost', 'session-real'])
    expect(existsSync(dirReal)).toBe(false)
    expect(host.registry.archivedSessionIds).toEqual([])
    expect(host.registry.workspaces[0]?.sessionIds).toEqual([])
    expect(service.ledgerSnapshot().entries).toEqual({})
  })

  it('user deleting a feed-listed session that native delete reports unknown skips not-found and keeps its ledger', async () => {
    // Given a feed-listed archived session (not no-data) whose native delete throws WorkspaceUnknownSessionError
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-raced', updatedAt: 10 }],
      persistedIds: ['session-raced'],
      archivedSessionIds: ['session-raced'],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-raced'] }],
    })
    await seedLedger(host, { 'session-raced': { archivedAt: 88, source: 'manual' } })
    const service = await settledService(host)
    host.registry.deleteSession = async () => {
      throw Object.assign(new Error('unknown session'), { name: 'WorkspaceUnknownSessionError' })
    }

    // When deleting the session
    const response = await service.deleteSessions(['session-raced'])

    // Then it is skipped as not-found and archive, workspace, and ledger state stay intact
    expect(response.results).toEqual([{ id: 'session-raced', status: 'skipped', reason: 'not-found' }])
    expect(host.registry.archivedSessionIds).toEqual(['session-raced'])
    expect(host.registry.workspaces[0]?.sessionIds).toEqual(['session-raced'])
    expect(service.ledgerSnapshot().entries['session-raced']).toEqual({ archivedAt: 88, source: 'manual' })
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
