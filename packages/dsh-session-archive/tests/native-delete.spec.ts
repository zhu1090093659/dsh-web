// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
})
