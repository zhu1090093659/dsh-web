import { spawn } from 'node:child_process'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createConnection } from 'node:net'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SshEngine, StreamExecOptions, StreamExecResult } from '../src/engine.ts'
import { SSH_API, type RemoteSessionSummary, type SshHostSummary } from '../src/protocol.ts'
import { RemoteProjectsConfigStore } from '../src/remote-projects/config-store.ts'
import { RemoteActionError, RemoteProjectsManager } from '../src/remote-projects/manager.ts'
import { makeRemoteProjectsRoutes } from '../src/remote-projects/routes.ts'
import { startHostTurnServer, type HostTurnServerHandle } from '../src/remote-projects/host-turn-server.ts'
import { REMOTE_NODE_COMMAND } from '../src/remote-projects/remote-scripts.ts'
import type { RemoteSessionMirror } from '../src/remote-projects/mirror.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

function runLocalNodeScript(stdin: string, env: NodeJS.ProcessEnv): Promise<StreamExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-'], { stdio: ['pipe', 'pipe', 'pipe'], env })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (c: Buffer) => out.push(c))
    child.stderr.on('data', (c: Buffer) => err.push(c))
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({
        success: code === 0,
        exitCode: code,
        timedOut: false,
        cancelled: false,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err).toString('utf8'),
        durationMs: 1,
        truncated: false,
      })
    })
    child.stdin.end(stdin)
  })
}

function callSocketRaw(socketPath: string, stdin: string): Promise<StreamExecResult> {
  return new Promise((resolve) => {
    const conn = createConnection(socketPath)
    let out = ''
    let responded = false
    conn.setEncoding('utf8')
    conn.on('connect', () => { conn.write(stdin) })
    conn.on('data', (chunk: string) => { out += chunk })
    conn.on('error', (err: Error & { code?: string }) => {
      responded = true
      resolve({
        success: false,
        exitCode: 42,
        timedOut: false,
        cancelled: false,
        stdout: Buffer.alloc(0),
        stderr: 'DSH_SSH_HOST_TURN_UNAVAILABLE:' + (err.code ?? '') + ':' + err.message,
        durationMs: 1,
        truncated: false,
      })
    })
    conn.on('close', () => {
      if (responded) return
      responded = true
      resolve({
        success: out.length > 0,
        exitCode: out.length > 0 ? 0 : 42,
        timedOut: false,
        cancelled: false,
        stdout: Buffer.from(out, 'utf8'),
        stderr: out.length > 0 ? '' : 'DSH_SSH_HOST_TURN_UNAVAILABLE:closed',
        durationMs: 1,
        truncated: false,
      })
    })
  })
}

function findSession(dev: { projects: Array<{ sessions: RemoteSessionSummary[] }>; ungroupedSessions: RemoteSessionSummary[] } | undefined, id: string): RemoteSessionSummary | undefined {
  if (dev === undefined) return undefined
  for (const p of dev.projects) {
    const hit = p.sessions.find(s => s.id === id)
    if (hit !== undefined) return hit
  }
  return dev.ungroupedSessions.find(s => s.id === id)
}

interface BridgeState {
  title: string
  pinned: boolean
  archived: boolean
  manualUnread: boolean
  completedTurn: number
  readTurn: number
  busy: boolean
}

async function setupHarness(options: { withBridge?: boolean } = {}) {
  const rootDir = mkdtempSync(join(tmpdir(), 'dsh-action-routes-'))
  cleanups.push(() => { rmSync(rootDir, { recursive: true, force: true }) })
  const remoteDsh = join(rootDir, 'remote-dsh')
  mkdirSync(join(remoteDsh, 'storages', 'session_projcache', 'sessions'), { recursive: true })
  mkdirSync(join(remoteDsh, 'sessions', '--srv-app--', 's1'), { recursive: true })
  const workspacePath = join(remoteDsh, 'storages', 'workspace.json')
  writeFileSync(workspacePath, JSON.stringify({
    unit: 'workspace',
    global: { initialized: true, workspaceIds: ['w1'], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { w1: { path: '/srv/app', title: 'app', sessionIds: ['s1'], createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-16T00:00:00Z' } } },
  }))
  writeFileSync(join(remoteDsh, 'storages', 'session_projcache', 'sessions', 's1.json'), JSON.stringify({
    record: {
      identity: { cwd: '/srv/app', createdAt: 1797000000000 },
      rows: {
        title: { val: 'Initial remote title' },
        sessionListMetadata: { val: { blank: false, lastPromptAt: 1797000001000 } },
      },
    },
  }))
  const header = JSON.stringify({ type: 'session', version: 4, id: 's1', createdAt: 1797000000000, cwd: '/srv/app' })
  const line1 = JSON.stringify({ type: 'turn/start', seq: 1, time: 1797000000100, data: { turn: 1 } })
  const line2 = JSON.stringify({ type: 'turn/end', seq: 2, time: 1797000000200, data: { turn: 1, reason: { kind: 'completed' } } })
  writeFileSync(join(remoteDsh, 'sessions', '--srv-app--', 's1', 'session.v4.jsonl'), [header, line1, line2].join('\n') + '\n')

  const state: BridgeState = {
    title: 'Initial remote title',
    pinned: false,
    archived: false,
    manualUnread: false,
    completedTurn: 1,
    readTurn: 1,
    busy: true,
  }
  const actionRequests: Array<Record<string, unknown>> = []
  let bridgeHandle: HostTurnServerHandle | undefined
  const socketPath = join(remoteDsh, 'dsh-ssh-host-turn.sock')
  if (options.withBridge !== false) {
    const pinnedSet = new Set<string>()
    const archivedSet = new Set<string>()
    const bridgeCtx = {
      get(name: string): unknown {
        if (name === 'sessionController') {
          return {
            async rename(req: { sessionId: string; title: string }) { state.title = req.title.trim(); return { title: state.title, seq: 9 } },
            async fork(req: { sessionId: string }) { actionRequests.push({ bridgeFork: req.sessionId }); return { sessionId: 's2-fork' } },
          }
        }
        if (name === 'workspaceController') {
          return {
            async pinSession({ sessionId }: { sessionId: string }) { pinnedSet.add(sessionId); state.pinned = true; return { pinnedSessionIds: [...pinnedSet] } },
            async unpinSession({ sessionId }: { sessionId: string }) { pinnedSet.delete(sessionId); state.pinned = false; return { pinnedSessionIds: [...pinnedSet] } },
            async archiveSession({ sessionId, stopActivity }: { sessionId: string; stopActivity?: boolean }) {
              if (state.busy && stopActivity !== true) {
                throw Object.assign(new Error('session still running'), {
                  code: 'workspace/session-active',
                  details: { sessionId, activity: [{ kind: 'turn', items: [] }] },
                })
              }
              state.busy = false
              state.archived = true
              archivedSet.add(sessionId)
              pinnedSet.delete(sessionId)
              state.pinned = false
              return { archivedSessionIds: [...archivedSet] }
            },
            async unarchiveSession({ sessionId }: { sessionId: string }) { archivedSet.delete(sessionId); state.archived = false; return { archivedSessionIds: [...archivedSet] } },
          }
        }
        if (name === 'sessionStatus') {
          return {
            async mark(_id: string, action: { type: string; throughTurn?: number }) {
              if (action.type === 'unread') state.manualUnread = true
              else if (action.type === 'read') { state.manualUnread = false; state.readTurn = action.throughTurn ?? state.completedTurn }
            },
            async *follow() {
              yield {
                type: 'baseline',
                items: [{ sessionId: 's1', completedTurn: state.completedTurn, readTurn: state.readTurn, manualUnread: state.manualUnread, failed: false }],
              }
            },
          }
        }
        return undefined
      },
    }
    bridgeHandle = startHostTurnServer(bridgeCtx, { socketPath })
    if (bridgeHandle === undefined) throw new Error('bridge server missing')
    await bridgeHandle.ready
    cleanups.push(() => { bridgeHandle?.close() })
  }

  const host: SshHostSummary = {
    alias: 'mac', host: '127.0.0.1', port: 22, user: 'tester', auth: 'key', keyReady: true, proxyJump: [], forwardAgent: false, tags: [], createdAt: 1700000000000, updatedAt: 1700000000000,
  } as unknown as SshHostSummary
  const engine = {
    list: () => [host],
    find: (alias: string) => (alias === 'mac' ? host : undefined),
    dropAlias: () => undefined,
    execStream: async (_alias: string, cmd: string, opts?: StreamExecOptions): Promise<StreamExecResult> => {
      const stdin = typeof opts?.stdin === 'string' ? opts.stdin : ''
      if (cmd !== REMOTE_NODE_COMMAND) {
        const parsed = JSON.parse(stdin.trim() || '{}') as Record<string, unknown>
        if (parsed.op === 'session-action') actionRequests.push(parsed)
        return callSocketRaw(socketPath, stdin)
      }
      return runLocalNodeScript(stdin, { ...process.env, DSH_HOME: remoteDsh })
    },
  } as unknown as SshEngine

  const configStore = new RemoteProjectsConfigStore(join(rootDir, 'projects.json'), join(rootDir, 'cache.json'))
  configStore.patchDevice({ alias: 'mac', enabled: true, dshHome: remoteDsh })
  const manager = new RemoteProjectsManager(engine, { store: configStore })
  cleanups.push(() => { manager.dispose() })
  await manager.syncDevice('mac', { force: true })
  return { rootDir, remoteDsh, workspacePath, socketPath, manager, state, actionRequests, hasBridge: bridgeHandle !== undefined }
}

function httpJson(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined
    const req = httpRequest(
      { host: '127.0.0.1', port, method, path, headers: payload !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {} },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown> }))
      },
    )
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

describe('remote session mutations across bridge and offline store', () => {
  it.runIf(process.platform !== 'win32')('operator pin and rename over the live bridge update remote service state and cached device summaries', async () => {
    // Given a synced remote device whose live bridge reports pin and rename support
    const h = await setupHarness()
    // When the operator pins and renames session s1
    const pin = await h.manager.mutateRemoteSession({ alias: 'mac', sessionId: 's1', action: 'pin' })
    const rename = await h.manager.mutateRemoteSession({ alias: 'mac', sessionId: 's1', action: 'rename', title: 'Fresh title' })
    // Then bridge actions reached remote controllers and the returned device reflects both changes immediately
    expect(pin.result.pinned).toBe(true)
    expect(rename.result.title).toBe('Fresh title')
    const dev = h.manager.listDevices().find(d => d.alias === 'mac')
    expect(findSession(dev, 's1')?.title).toBe('Fresh title')
    expect(findSession(dev, 's1')?.pinned).toBe(true)
    expect(h.state.title).toBe('Fresh title')
  })

  it.runIf(process.platform !== 'win32')('operator archiving a running remote session gets session-active refusal and can confirm stop-and-archive', async () => {
    // Given a busy remote session on the live bridge
    const h = await setupHarness()
    // When archive is attempted without stopActivity and then confirmed with it
    let refusal: unknown
    try { await h.manager.mutateRemoteSession({ alias: 'mac', sessionId: 's1', action: 'archive' }) } catch (error) { refusal = error }
    const confirmed = await h.manager.mutateRemoteSession({ alias: 'mac', sessionId: 's1', action: 'archive', stopActivity: true })
    // Then first refusal carries workspace/session-active and confirmation archives remotely
    expect(refusal).toBeInstanceOf(RemoteActionError)
    expect((refusal as RemoteActionError).code).toBe('workspace/session-active')
    expect(confirmed.result.archived).toBe(true)
    expect(findSession(h.manager.listDevices()[0], 's1')?.archived).toBe(true)
  })

  it('operator pin and archive while the bridge is down fall back to atomic workspace.json writes without touching other fields', async () => {
    // Given a device whose live bridge is unreachable
    const h = await setupHarness({ withBridge: false })
    await h.manager.syncDevice('mac', { force: true })
    expect(h.manager.listDevices()[0]?.hostTurnAvailable).toBe(false)
    // When pin, archive, unarchive run offline against storages/workspace.json
    await h.manager.mutateRemoteSession({ alias: 'mac', sessionId: 's1', action: 'pin' })
    const pinnedOnDisk = JSON.parse(readFileSync(h.workspacePath, 'utf8')) as { global: { pinnedSessionIds: string[]; archivedSessionIds: string[] }; unit: string }
    await h.manager.mutateRemoteSession({ alias: 'mac', sessionId: 's1', action: 'archive' })
    const archivedOnDisk = JSON.parse(readFileSync(h.workspacePath, 'utf8')) as { global: { pinnedSessionIds: string[]; archivedSessionIds: string[] }; unit: string }
    await h.manager.mutateRemoteSession({ alias: 'mac', sessionId: 's1', action: 'unarchive' })
    const restoredOnDisk = JSON.parse(readFileSync(h.workspacePath, 'utf8')) as { global: { archivedSessionIds: string[] }; tables: { workspaces: { w1: { sessionIds: string[] } } } }
    // Then workspace.json flags follow native archive semantics and preserve unit/table fields
    expect(pinnedOnDisk.global.pinnedSessionIds).toEqual(['s1'])
    expect(archivedOnDisk.global.pinnedSessionIds).toEqual([])
    expect(archivedOnDisk.global.archivedSessionIds).toEqual(['s1'])
    expect(archivedOnDisk.unit).toBe('workspace')
    expect(restoredOnDisk.global.archivedSessionIds).toEqual([])
    expect(restoredOnDisk.tables.workspaces.w1.sessionIds).toEqual(['s1'])
  })

  it.runIf(process.platform !== 'win32')('operator session-action HTTP route mirrors rename into local mirror, reports conflicts as 409, and enforces guards', async () => {
    // Given routes with a manager returning action results and a fake mirror registry
    const h = await setupHarness()
    const mirrorStub = {
      targets: () => [{ localId: 'local-mirror-1', alias: 'mac', remoteId: 's1' }],
      localIdForRemote: (alias: string, remoteId: string) => (alias === 'mac' && remoteId === 's1' ? 'local-mirror-1' : undefined),
      syncLocalMirror: async (localId: string) => (localId === 'local-mirror-1' ? 77 : undefined),
      openMirror: async () => ({ sessionId: 'local-fork-1', mirrorSessionIds: ['local-fork-1'] }),
      sessionIds: () => ['local-mirror-1'],
    } as unknown as RemoteSessionMirror
    const built = makeRemoteProjectsRoutes({ manager: h.manager, allowed: () => true, mirror: mirrorStub })
    const byPath = new Map(built.routes.map(r => [r.path, r.handler]))
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      const handler = byPath.get(path)
      if (handler === undefined) { res.writeHead(404); res.end(); return }
      void Promise.resolve(handler(req, res))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>(resolve => { built.closeAllClients(); server.close(() => resolve()) }))
    const port = (server.address() as AddressInfo).port

    // When rename, busy archive, GET and invalid requests hit the route
    const renamed = await httpJson(port, 'POST', SSH_API.projectsSessionAction, { alias: 'mac', sessionId: 's1', action: 'rename', title: 'Route title' })
    h.state.busy = true
    const conflict = await httpJson(port, 'POST', SSH_API.projectsSessionAction, { alias: 'mac', sessionId: 's1', action: 'archive' })
    const wrongMethod = await httpJson(port, 'GET', SSH_API.projectsSessionAction)
    const badBody = await httpJson(port, 'POST', SSH_API.projectsSessionAction, { alias: 'mac' })

    // Then rename syncs the local mirror seq and conflict/error statuses preserve machine-readable codes
    expect(renamed.status).toBe(200)
    expect(renamed.body.result).toMatchObject({ title: 'Route title', localMirrorId: 'local-mirror-1', localSeq: 77 })
    expect(renamed.body.mirrorTargets).toEqual([{ localId: 'local-mirror-1', alias: 'mac', remoteId: 's1' }])
    expect(conflict.status).toBe(409)
    expect(conflict.body.code).toBe('workspace/session-active')
    expect(conflict.body.details).toEqual({ sessionId: 's1', activity: [{ kind: 'turn', items: [] }] })
    expect(wrongMethod.status).toBe(405)
    expect(badBody.status).toBe(400)
  })
})
