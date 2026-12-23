import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startHostTurnServer } from '../src/remote-projects/host-turn-server.ts'
import type { HostTurnResponse } from '../src/remote-projects/host-turn-protocol.ts'

const tempDirs: string[] = []
const closers: Array<() => void> = []

afterEach(() => {
  for (const close of closers.splice(0)) close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function requestSocket(socketPath: string, request: unknown): Promise<HostTurnResponse[]> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(socketPath)
    let buffer = ''
    const out: HostTurnResponse[] = []
    conn.setEncoding('utf8')
    conn.on('connect', () => { conn.write(JSON.stringify(request) + '\n') })
    conn.on('data', (chunk: string) => {
      buffer += chunk
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line !== '') out.push(JSON.parse(line) as HostTurnResponse)
        nl = buffer.indexOf('\n')
      }
    })
    conn.on('end', () => resolve(out))
    conn.on('close', () => resolve(out))
    conn.on('error', reject)
  })
}

interface ReadingRec { completedTurn: number; readTurn: number; manualUnread: boolean; failed: boolean }

function makeBridgeHost() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-actions-'))
  tempDirs.push(dir)
  const socketPath = join(dir, 'dsh-ssh-host-turn.sock')
  const renames: Array<{ sessionId: string; title: string }> = []
  const forks: Array<Record<string, unknown>> = []
  const archiveCalls: Array<{ sessionId: string; stopActivity?: boolean }> = []
  const pinned = new Set<string>()
  const archived = new Set<string>()
  const records = new Map<string, ReadingRec>([
    ['s1', { completedTurn: 3, readTurn: 1, manualUnread: false, failed: false }],
  ])

  const sessionController = {
    async rename(req: { sessionId: string; title: string }) {
      renames.push(req)
      if (req.title.trim() === '') {
        throw Object.assign(new Error('title invalid'), { code: 'session/title-invalid' })
      }
      return { title: req.title.trim(), seq: 42 }
    },
    async fork(req: Record<string, unknown>) {
      forks.push(req)
      return { sessionId: 'session-forked-9' }
    },
  }
  const workspaceController = {
    async pinSession({ sessionId }: { sessionId: string }) { pinned.add(sessionId); return { pinnedSessionIds: [...pinned] } },
    async unpinSession({ sessionId }: { sessionId: string }) { pinned.delete(sessionId); return { pinnedSessionIds: [...pinned] } },
    async archiveSession({ sessionId, stopActivity }: { sessionId: string; stopActivity?: boolean }) {
      archiveCalls.push({ sessionId, ...(stopActivity !== undefined ? { stopActivity } : {}) })
      if (sessionId === 'busy-s' && stopActivity !== true) {
        throw Object.assign(new Error('session has running work'), {
          code: 'workspace/session-active',
          details: { sessionId, activity: [{ kind: 'subagent', items: [{ id: 'child-1', label: 'child' }] }] },
        })
      }
      archived.add(sessionId)
      pinned.delete(sessionId)
      return { archivedSessionIds: [...archived] }
    },
    async unarchiveSession({ sessionId }: { sessionId: string }) { archived.delete(sessionId); return { archivedSessionIds: [...archived] } },
  }
  const sessionStatus = {
    async mark(sessionId: string, action: { type: string; throughTurn?: number }) {
      const prev = records.get(sessionId) ?? { completedTurn: 0, readTurn: 0, manualUnread: false, failed: false }
      const throughTurn = action.throughTurn ?? 0
      records.set(sessionId, {
        ...prev,
        manualUnread: action.type === 'acknowledge' ? prev.manualUnread : action.type === 'unread',
        readTurn: action.type === 'unread' ? prev.readTurn : Math.max(prev.readTurn, Math.min(throughTurn, prev.completedTurn)),
      })
    },
    async *follow() {
      yield {
        type: 'baseline',
        items: [...records.entries()].map(([sessionId, rec]) => ({ sessionId, ...rec })),
      }
    },
  }
  const ctx = {
    get(name: string): unknown {
      if (name === 'sessionController') return sessionController
      if (name === 'workspaceController') return workspaceController
      if (name === 'sessionStatus') return sessionStatus
      return undefined
    },
  }
  const server = startHostTurnServer(ctx, { socketPath })
  if (server === undefined) throw new Error('bridge server failed to start')
  closers.push(() => server.close())
  return { socketPath, ready: server.ready, renames, forks, archiveCalls, pinned, archived, records }
}

describe.skipIf(process.platform === 'win32')('host turn session action bridge', () => {
  it('operator renaming a remote session writes through the owning session controller', async () => {
    // Given a bridge server with a remote session controller
    const host = makeBridgeHost()
    await host.ready
    // When the operator renames the session and also attempts a blank title
    const ok = await requestSocket(host.socketPath, { op: 'session-action', action: 'rename', sessionId: 's1', title: '  Renamed plan  ' })
    const bad = await requestSocket(host.socketPath, { op: 'session-action', action: 'rename', sessionId: 's1', title: '   ' })
    // Then the accepted title and seq return from the controller and blank titles are refused
    expect(ok).toEqual([{ type: 'session-action-ok', action: 'rename', sessionId: 's1', title: 'Renamed plan', seq: 42 }])
    expect(host.renames).toEqual([{ sessionId: 's1', title: '  Renamed plan  ' }])
    expect(bad[0]).toMatchObject({ type: 'error', error: 'session title must not be empty' })
  })

  it('operator forking from the menu creates an ordinary remote session rather than a side child', async () => {
    // Given a bridge server with fork support on the remote controller
    const host = makeBridgeHost()
    await host.ready
    // When a session fork action arrives without origin side
    const out = await requestSocket(host.socketPath, { op: 'session-action', action: 'fork', sessionId: 's1', allowMigration: false })
    // Then the fork omits origin so the child is an ordinary sidebar session
    expect(out).toEqual([{ type: 'session-action-ok', action: 'fork', sessionId: 'session-forked-9' }])
    expect(host.forks).toEqual([{ sessionId: 's1', allowMigration: false }])
    expect('origin' in host.forks[0]!).toBe(false)
  })

  it('operator pinning and archiving updates remote workspace registry and preserves active refusal details', async () => {
    // Given a bridge server backed by workspaceController and a busy session
    const host = makeBridgeHost()
    await host.ready
    // When pin, unpin, busy archive and forced stop-archive run
    const pinOut = await requestSocket(host.socketPath, { op: 'session-action', action: 'pin', sessionId: 's1' })
    const unpinOut = await requestSocket(host.socketPath, { op: 'session-action', action: 'unpin', sessionId: 's1' })
    const busyOut = await requestSocket(host.socketPath, { op: 'session-action', action: 'archive', sessionId: 'busy-s' })
    const forcedOut = await requestSocket(host.socketPath, { op: 'session-action', action: 'archive', sessionId: 'busy-s', stopActivity: true })
    const unarchiveOut = await requestSocket(host.socketPath, { op: 'session-action', action: 'unarchive', sessionId: 'busy-s' })
    // Then pin sets clear and archive refusal carries activity details for the confirmation dialog
    expect(pinOut[0]).toMatchObject({ type: 'session-action-ok', pinned: true })
    expect(unpinOut[0]).toMatchObject({ type: 'session-action-ok', pinned: false })
    expect(busyOut[0]).toEqual({
      type: 'error',
      error: 'session has running work',
      code: 'workspace/session-active',
      details: { sessionId: 'busy-s', activity: [{ kind: 'subagent', items: [{ id: 'child-1', label: 'child' }] }] },
    })
    expect(forcedOut[0]).toMatchObject({ type: 'session-action-ok', archived: true, pinned: false })
    expect(unarchiveOut[0]).toMatchObject({ type: 'session-action-ok', archived: false })
    expect(host.archived.size).toBe(0)
  })

  it('operator marking unread and read uses the remote session status service and reading list', async () => {
    // Given a bridge server with a session status record at completedTurn 3
    const host = makeBridgeHost()
    await host.ready
    // When unread then read are marked and the reading list is requested
    const unreadOut = await requestSocket(host.socketPath, { op: 'session-action', action: 'mark-unread', sessionId: 's1' })
    const readOut = await requestSocket(host.socketPath, { op: 'session-action', action: 'mark-read', sessionId: 's1' })
    const listOut = await requestSocket(host.socketPath, { op: 'list-reading' })
    // Then manual unread flips and read advances readTurn through completedTurn 3
    expect(unreadOut[0]).toMatchObject({ type: 'session-action-ok', reading: { completedTurn: 3, readTurn: 1, manualUnread: true } })
    expect(readOut[0]).toMatchObject({ type: 'session-action-ok', reading: { completedTurn: 3, readTurn: 3, manualUnread: false } })
    expect(listOut).toEqual([{ type: 'reading-list', items: [{ sessionId: 's1', completedTurn: 3, readTurn: 3, manualUnread: false, failed: false }] }])
  })
})
