// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ArchiveService } from '../src/host/janitor.ts'
import { writeJsonAtomic } from '../src/host/ledger.ts'
import { createFakeHost, fakeContext, writeProjcache } from './fixtures.ts'

async function seedLedger(home: string, entries: Record<string, { archivedAt: number; source: 'manual' | 'auto' }>): Promise<void> {
  await writeJsonAtomic(join(home, 'dsh-session-archive', 'archive-ledger.json'), { version: 1, entries })
}

describe('native workspaceRegistry.deleteSession path (DSH >=0.4.1-alpha.2)', () => {
  it('operator deletes official SQLite sessions through workspaceRegistry.deleteSession with busy-free precondition', async () => {
    // Given a host exposing canDeleteSessions: true and deleteSession
    const calls: Array<{ id: string; preconditionOk: boolean }> = []
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-sql', updatedAt: 10, cwd: '/Users/demo' }],
      workspaces: [{ id: 'ws-1', path: '/Users/demo', title: 'Demo', sessionIds: ['session-sql'] }],
      archivedSessionIds: ['session-sql'],
      persistedIds: ['session-sql'],
    })
    const segmentsDir = join(host.home, 'sessions', '.segments')
    mkdirSync(segmentsDir, { recursive: true })
    writeFileSync(join(segmentsDir, 'sessions.sqlite'), '')
    writeProjcache(host.home, { 'session-sql': { title: 'SQLite Session', createdAt: 5 } })
    await seedLedger(host.home, { 'session-sql': { archivedAt: 123, source: 'manual' } })

    Object.assign(host.registry, {
      canDeleteSessions: true,
      async deleteSession(id: string, opts?: { precondition?: () => Promise<boolean> | boolean }) {
        const ok = opts?.precondition ? await opts.precondition() : true
        calls.push({ id, preconditionOk: ok })
        if (!ok) return []
        return [id]
      },
    })

    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
    service.applyConfig({ enabled: true })
    await service.start()

    // When inspecting inventory and deleting the session
    const inv = await service.inventory()
    expect(inv.canDeleteSessions).toBe(true)
    const response = await service.deleteSessions(['session-sql'])

    // Then precondition passes (ignoring self busy mark), native delete succeeds, and ledger cleans up
    expect(calls).toEqual([{ id: 'session-sql', preconditionOk: true }])
    expect(response.results).toEqual([{ id: 'session-sql', status: 'ok' }])
    expect(service.ledgerSnapshot().entries['session-sql']).toBeUndefined()
    const projcache = JSON.parse(readFileSync(join(host.home, 'storages', 'session_projcache.json'), 'utf8')) as {
      tables: { sessions: Record<string, unknown> }
    }
    expect(projcache.tables.sessions['session-sql']).toEqual({
      identity: { createdAt: 5 },
      rows: { title: { ver: 1, seq: 1, val: 'SQLite Session' } },
    })
  })

  it('operator sees a declined native precondition keep the session and its archive ledger entry', async () => {
    // Given a host whose deleteSession resolves an empty list when the precondition declines
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-raced', updatedAt: 10 }],
      archivedSessionIds: ['session-raced'],
      persistedIds: ['session-raced'],
    })
    await seedLedger(host.home, { 'session-raced': { archivedAt: 321, source: 'manual' } })
    Object.assign(host.registry, {
      canDeleteSessions: true,
      async deleteSession() {
        return []
      },
    })
    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
    service.applyConfig({ enabled: true })
    await service.start()

    // When deleting the session
    const response = await service.deleteSessions(['session-raced'])

    // Then it is reported as not deleted and the ledger entry survives
    expect(response.results).toEqual([
      expect.objectContaining({ id: 'session-raced', status: 'skipped', reason: 'current' }),
    ])
    expect(service.ledgerSnapshot().entries['session-raced']).toEqual({ archivedAt: 321, source: 'manual' })
  })

  it('operator sees a subagent root with a surviving creator skipped as family-protected', async () => {
    // Given a stored parent and child where only the child is selected
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'parent-alive', updatedAt: 9 },
        { sessionId: 'session-child', updatedAt: 10, parentSessionId: 'parent-alive' },
      ],
      archivedSessionIds: ['session-child'],
      persistedIds: ['session-child', 'parent-alive'],
    })
    await seedLedger(host.home, { 'session-child': { archivedAt: 1, source: 'manual' } })
    Object.assign(host.registry, {
      canDeleteSessions: true,
      async deleteSession() {
        throw Object.assign(new Error('creator still exists'), { name: 'WorkspaceSessionDeleteOriginError' })
      },
    })
    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
    service.applyConfig({ enabled: true })
    await service.start()

    // When deleting
    const response = await service.deleteSessions(['session-child'])

    // Then the refusal is reported as family-protected and the ledger survives
    expect(response.results).toEqual([
      expect.objectContaining({ id: 'session-child', status: 'skipped', reason: 'family-protected' }),
    ])
    expect(service.ledgerSnapshot().entries['session-child']).toEqual({ archivedAt: 1, source: 'manual' })
  })

  it('operator gets missing-seam refusal when canDeleteSessions is false without touching files', async () => {
    // Given a host publishing canDeleteSessions: false
    let called = false
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-no', updatedAt: 10 }],
      archivedSessionIds: ['session-no'],
      persistedIds: ['session-no'],
    })
    Object.assign(host.registry, {
      canDeleteSessions: false,
      async deleteSession() {
        called = true
        return []
      },
    })
    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
    service.applyConfig({ enabled: true })
    await service.start()

    // When deleting
    const response = await service.deleteSessions(['session-no'])
    // Then every target is refused with missing-seam without invoking deleteSession
    expect(called).toBe(false)
    expect(response.results).toEqual([
      expect.objectContaining({ id: 'session-no', status: 'failed', reason: 'missing-seam' }),
    ])
  })

  it('operator sees release timeout mapped to busy and remaining entries preserved on partial delete failure', async () => {
    // Given a parent + child family where deleteSession throws partial failure
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-parent', updatedAt: 10 },
        { sessionId: 'session-child', updatedAt: 11, parentSessionId: 'session-parent' },
        { sessionId: 'session-busy', updatedAt: 12 },
      ],
      archivedSessionIds: ['session-parent', 'session-child', 'session-busy'],
      persistedIds: ['session-parent', 'session-child', 'session-busy'],
    })
    await seedLedger(host.home, {
      'session-parent': { archivedAt: 1, source: 'manual' },
      'session-child': { archivedAt: 1, source: 'manual' },
      'session-busy': { archivedAt: 1, source: 'manual' },
    })
    Object.assign(host.registry, {
      canDeleteSessions: true,
      async deleteSession(id: string) {
        if (id === 'session-busy') {
          throw Object.assign(new Error('timeout'), { name: 'WorkspaceSessionReleaseTimeoutError' })
        }
        throw Object.assign(new Error('partial'), {
          name: 'WorkspaceSessionDeleteFailedError',
          remainingSessionIds: ['session-parent'],
        })
      },
    })

    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
    service.applyConfig({ enabled: true })
    await service.start()

    // When deleting both
    const response = await service.deleteSessions(['session-parent', 'session-child', 'session-busy'])
    // Then child cleans up, parent stays failed, and busy maps to reason 'busy'
    const byId = new Map(response.results.map(r => [r.id, r]))
    expect(byId.get('session-child')?.status).toBe('ok')
    expect(byId.get('session-parent')?.status).toBe('failed')
    expect(byId.get('session-busy')).toEqual(expect.objectContaining({ status: 'failed', reason: 'busy' }))
    expect(service.ledgerSnapshot().entries['session-child']).toBeUndefined()
    expect(service.ledgerSnapshot().entries['session-parent']).toEqual({ archivedAt: 1, source: 'manual' })
  })

  it('operator reads canDeleteSessions from workspaceRegistry and refuses missing-seam even when sessionPersistence advertises delete support', async () => {
    // Given workspaceRegistry.canDeleteSessions === false and a decoy sessionPersistence claiming delete: true
    let persistenceCalls = 0
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-no', updatedAt: 10 }],
      archivedSessionIds: ['session-no'],
      persistedIds: ['session-no'],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-no'] }],
      canDeleteSessions: false,
    })
    const dir = join(host.home, 'sessions', '--demo--', 'no')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.jsonl'), '{}')
    await seedLedger(host.home, { 'session-no': { archivedAt: 444, source: 'manual' } })
    const sessionPersistence = {
      capabilities() {
        persistenceCalls += 1
        return { delete: true }
      },
      async reserveDeletion() {
        persistenceCalls += 1
        return { delete: async () => {}, release: async () => {} }
      },
    }
    const service = new ArchiveService(fakeContext(host, { sessionPersistence }) as never, { dshHome: host.home })
    await service.start()
    try {
      // When inventory is read and deletion is requested
      const inv = await service.inventory()
      const response = await service.deleteSessions(['session-no'])

      // Then capability state comes only from workspaceRegistry, refuses missing-seam, and never probes persistence fallbacks
      expect(inv.canDeleteSessions).toBe(false)
      expect(persistenceCalls).toBe(0)
      expect(host.registry.deleteSessionCalls).toEqual([])
      expect(response.results).toEqual([
        expect.objectContaining({ id: 'session-no', status: 'failed', reason: 'missing-seam' }),
      ])
      expect(existsSync(dir)).toBe(true)
      expect(host.registry.archivedSessionIds).toEqual(['session-no'])
      expect(host.registry.workspaces[0]?.sessionIds).toEqual(['session-no'])
      expect(service.ledgerSnapshot().entries['session-no']).toEqual({ archivedAt: 444, source: 'manual' })
    } finally {
      service.stop()
    }
  })

  it('user deletes through workspaceRegistry when canDeleteSessions is true without probing sessionPersistence', async () => {
    // Given workspaceRegistry.canDeleteSessions === true while sessionPersistence throws on every method
    let persistenceCalls = 0
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-yes', updatedAt: 10 }],
      archivedSessionIds: ['session-yes'],
      persistedIds: ['session-yes'],
      canDeleteSessions: true,
    })
    await seedLedger(host.home, { 'session-yes': { archivedAt: 10, source: 'manual' } })
    const sessionPersistence = {
      capabilities() {
        persistenceCalls += 1
        throw new Error('plugin must not probe sessionPersistence.capabilities')
      },
      async reserveDeletion() {
        persistenceCalls += 1
        throw new Error('plugin must not call sessionPersistence.reserveDeletion')
      },
    }
    const service = new ArchiveService(fakeContext(host, { sessionPersistence }) as never, { dshHome: host.home })
    await service.start()
    try {
      // When inventory is read and native deletion runs
      const inv = await service.inventory()
      const response = await service.deleteSessions(['session-yes'])

      // Then native path deletes and cleans the ledger without touching sessionPersistence
      expect(inv.canDeleteSessions).toBe(true)
      expect(persistenceCalls).toBe(0)
      expect(host.registry.deleteSessionCalls).toEqual(['session-yes'])
      expect(response.results).toEqual([{ id: 'session-yes', status: 'ok' }])
      expect(service.ledgerSnapshot().entries).toEqual({})
    } finally {
      service.stop()
    }
  })

  it('operator maps thrown native delete-unsupported errors to missing-seam without mutating archive or ledger state', async () => {
    // Given two independent sessions whose native delete rejects with unsupported signals
    const host = createFakeHost({
      feedItems: [
        { sessionId: 'session-unsupported-name', updatedAt: 20 },
        { sessionId: 'session-unsupported-code', updatedAt: 10 },
      ],
      persistedIds: ['session-unsupported-name', 'session-unsupported-code'],
      archivedSessionIds: ['session-unsupported-name', 'session-unsupported-code'],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-unsupported-name', 'session-unsupported-code'] }],
    })
    await seedLedger(host.home, {
      'session-unsupported-name': { archivedAt: 1, source: 'manual' },
      'session-unsupported-code': { archivedAt: 2, source: 'manual' },
    })
    Object.assign(host.registry, {
      async deleteSession(id: string) {
        if (id === 'session-unsupported-name') {
          throw Object.assign(new Error('unsupported by name'), { name: 'WorkspaceSessionDeleteUnsupportedError' })
        }
        throw Object.assign(new Error('SESSION_DELETE_UNSUPPORTED'), { code: 'SESSION_DELETE_UNSUPPORTED' })
      },
    })
    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
    await service.start()

    // When deleting both
    const response = await service.deleteSessions(['session-unsupported-name', 'session-unsupported-code'])
    const byId = new Map(response.results.map((entry) => [entry.id, entry]))

    // Then both fail with missing-seam and keep archive, workspace, and ledger state
    expect(byId.get('session-unsupported-name')).toMatchObject({ status: 'failed', reason: 'missing-seam' })
    expect(byId.get('session-unsupported-code')).toMatchObject({ status: 'failed', reason: 'missing-seam' })
    expect(host.registry.archivedSessionIds.slice().sort()).toEqual(['session-unsupported-code', 'session-unsupported-name'])
    expect(host.registry.workspaces[0]?.sessionIds.slice().sort()).toEqual(['session-unsupported-code', 'session-unsupported-name'])
    expect(service.ledgerSnapshot().entries).toEqual({
      'session-unsupported-name': { archivedAt: 1, source: 'manual' },
      'session-unsupported-code': { archivedAt: 2, source: 'manual' },
    })
  })

  it('user retrying after a native write-lock conflict deletes the session and cleans its ledger', async () => {
    // Given an archived session whose first native delete rejects with SessionAlreadyOwnedError and whose second succeeds
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-locked', updatedAt: 10 }],
      persistedIds: ['session-locked'],
      archivedSessionIds: ['session-locked'],
    })
    await seedLedger(host.home, { 'session-locked': { archivedAt: 50, source: 'manual' } })
    let attempt = 0
    const nativeDelete = host.registry.deleteSession.bind(host.registry)
    host.registry.deleteSession = async (id: string, opts?: { precondition?: () => Promise<boolean> }) => {
      attempt += 1
      if (attempt === 1) {
        throw Object.assign(new Error('session is already owned by a write handle'), { name: 'SessionAlreadyOwnedError' })
      }
      return nativeDelete(id, opts)
    }
    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
    await service.start()

    // When the first attempt and a retry run
    const first = await service.deleteSessions(['session-locked'])
    const ledgerAfterFirst = service.ledgerSnapshot().entries['session-locked']
    const archivedAfterFirst = host.registry.archivedSessionIds
    const second = await service.deleteSessions(['session-locked'])

    // Then the lock conflict reports busy with ledger retained and the retry completes
    expect(first.results).toEqual([expect.objectContaining({ id: 'session-locked', status: 'failed', reason: 'busy' })])
    expect(ledgerAfterFirst).toEqual({ archivedAt: 50, source: 'manual' })
    expect(archivedAfterFirst).toEqual(['session-locked'])
    expect(second.results).toEqual([{ id: 'session-locked', status: 'ok' }])
    expect(service.ledgerSnapshot().entries['session-locked']).toBeUndefined()
  })

  it('operator cleans no-data family members on SESSION_NOT_FOUND while skipping feed-listed members as not-found', async () => {
    // Given an orphan parent with no storage (no-data) and a feed-listed child, both archived and unprotected
    const host = createFakeHost({
      feedItems: [{ sessionId: 'session-live-child', updatedAt: 10, parentSessionId: 'session-ghost-parent' }],
      persistedIds: ['session-live-child'],
      archivedSessionIds: ['session-ghost-parent', 'session-live-child'],
      workspaces: [{ id: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['session-ghost-parent', 'session-live-child'] }],
    })
    await seedLedger(host.home, {
      'session-ghost-parent': { archivedAt: 11, source: 'manual' },
      'session-live-child': { archivedAt: 12, source: 'manual' },
    })
    Object.assign(host.registry, {
      async deleteSession() {
        throw Object.assign(new Error('session not found'), { code: 'SESSION_NOT_FOUND' })
      },
    })
    const service = new ArchiveService(fakeContext(host) as never, { dshHome: host.home })
    await service.start()

    // When the parent is targeted, cascading to the family
    const response = await service.deleteSessions(['session-ghost-parent'])
    const byId = new Map(response.results.map((entry) => [entry.id, entry]))

    // Then only the no-data orphan member is cleaned and its ledger entry removed
    expect(byId.get('session-ghost-parent')).toEqual({ id: 'session-ghost-parent', status: 'ok' })
    expect(byId.get('session-live-child')).toEqual({ id: 'session-live-child', status: 'skipped', reason: 'not-found' })
    expect(host.registry.archivedSessionIds).toEqual(['session-live-child'])
    expect(host.registry.workspaces[0]?.sessionIds).toEqual(['session-live-child'])
    expect(service.ledgerSnapshot().entries).toEqual({
      'session-live-child': { archivedAt: 12, source: 'manual' },
    })
  })
})
