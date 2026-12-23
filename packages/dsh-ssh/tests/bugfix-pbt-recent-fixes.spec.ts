// @vitest-environment jsdom
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { createConnection, createServer } from 'node:net'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import type { Client } from 'ssh2'
import { createPrng, forAll, type Prng } from '../../../shared/testing/pbt.ts'
import type { SshEngine, StreamExecOptions, StreamExecResult } from '../src/engine.ts'
import { DEFAULTS, parseJumpSpec, type PoolEngine, type PoolRecord } from '../src/engine/connection-pool.ts'
import { execStreamCommand } from '../src/engine/stream-exec.ts'
import { HostStore } from '../src/store.ts'
import type {
  RemoteDeviceSnapshot,
  RemoteProjectSummary,
  RemoteProjectsClientFrame,
  RemoteProjectsServerFrame,
  RemoteSessionPage,
  RemoteSessionSummary,
  SshHostSummary,
} from '../src/protocol.ts'
import type { RemoteProjectsStreamConnection } from '../src/client/api.ts'
import { RemoteProjectsController, type RemoteProjectsApi } from '../src/client/remote-projects/controller.ts'
import { computeSidebarMenuFrame } from '../src/client/remote-projects/DeviceSelector.tsx'
import { RemoteProjectsConfigStore } from '../src/remote-projects/config-store.ts'
import { RemoteProjectsManager } from '../src/remote-projects/manager.ts'
import { startHostTurnServer } from '../src/remote-projects/host-turn-server.ts'
import type { HostTurnResponse } from '../src/remote-projects/host-turn-protocol.ts'
import {
  buildRemoteTurnCommand,
  buildRemoteTurnStdin,
  satisfiesDshVersionRange,
  type RemoteTurnCommandInput,
  type RemoteTurnImageInput,
} from '../src/remote-projects/remote-scripts.ts'
import { parseHeadlessEventLine } from '../src/remote-projects/session-parser.ts'
import { parseLauncherStatus } from '../../dsh-task-board-ssh/src/core/launcher.ts'
import { HOST_ALIAS_RE, parseSshTarget } from '../../dsh-task-board-ssh/src/core/target.ts'
import { SshSettingsError, SshSettingsWriter, parseSshSettings, type SettingsFace } from '../../dsh-task-board-ssh/src/host/settings.ts'
import { createTestSecretVault } from './helpers/secret-vault.ts'

const tempDirs: string[] = []
const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function hostSummary(alias: string): SshHostSummary {
  return {
    alias,
    host: alias + '.lan',
    port: 22,
    user: 'zcl',
    auth: 'key',
    keyReady: true,
    proxyJump: [],
    forwardAgent: false,
    tags: [],
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  }
}

function streamResult(partial: Partial<StreamExecResult> = {}): StreamExecResult {
  return {
    success: true,
    exitCode: 0,
    timedOut: false,
    cancelled: false,
    stdout: Buffer.alloc(0),
    stderr: '',
    durationMs: 1,
    truncated: false,
    ...partial,
  }
}

function runNodeStdin(stdin: string | Buffer): Promise<StreamExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-'], { stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (c: Buffer) => out.push(c))
    child.stderr.on('data', (c: Buffer) => err.push(c))
    child.on('error', reject)
    child.on('close', (code) => {
      resolve(streamResult({
        success: code === 0,
        exitCode: code,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err).toString('utf8'),
      }))
    })
    child.stdin.end(stdin)
  })
}

function seedSessionFixture(root: string, sessionId: string, openTurn: boolean): void {
  const sessionDir = join(root, 'sessions', '--srv-demo-app--', sessionId)
  const cacheDir = join(root, 'storages', 'session_projcache', 'sessions')
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(
    join(root, 'storages', 'workspace.json'),
    JSON.stringify({
      unit: 'workspace',
      global: { initialized: true, workspaceIds: ['ws-1'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: {
        workspaces: {
          'ws-1': {
            path: '/srv/demo-app',
            title: 'demo-app',
            sessionIds: [sessionId],
            createdAt: '2026-12-10T00:00:00.000Z',
            updatedAt: '2026-12-16T08:00:00.000Z',
          },
        },
      },
    }),
  )
  writeFileSync(
    join(cacheDir, sessionId + '.json'),
    JSON.stringify({
      version: 7,
      record: {
        identity: { formatVersion: 4, createdAt: 1797000000000, cwd: '/srv/demo-app' },
        rows: {
          title: { ver: 1, seq: 10, val: 'Session ' + sessionId },
          sessionListMetadata: { ver: 1, seq: 10, val: { blank: false, lastPromptAt: 1797100000000 } },
          turnBoundary: { ver: 2, seq: 10, val: { openTurnStartSeq: openTurn ? 1 : null, lastTurn: 1 } },
          sessionStats: { ver: 1, seq: 10, val: { turns: 1, steps: 1 } },
        },
      },
    }),
  )
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1797000000000, cwd: '/srv/demo-app' }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: 1797000001000, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: 1797000002000, data: { content: [{ type: 'text', text: 'go' }] } }),
  ]
  if (!openTurn) {
    lines.push(JSON.stringify({ type: 'turn/end', seq: 3, time: 1797000003000, data: { turn: 1, reason: { kind: 'completed' } } }))
  }
  writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines.join('\n'), 'utf8')))
}

function sessionSummary(id: string, running: boolean): RemoteSessionSummary {
  return {
    id,
    workspaceId: 'ws-1',
    cwd: '/srv/demo-app',
    title: 'Session ' + id,
    createdAt: 1797000000000,
    updatedAt: 1797100000000,
    pinned: false,
    archived: false,
    blank: false,
    running,
    turns: 1,
    steps: 1,
  }
}

function sessionPage(alias: string, sessionId: string, running: boolean, unchanged = false): RemoteSessionPage {
  return {
    alias,
    sessionId,
    cwd: '/srv/demo-app',
    title: 'Session ' + sessionId,
    fileVersion: '100:200',
    unchanged,
    items: unchanged ? [] : [{ seq: 2, time: 1797000002000, kind: 'user', text: 'go' }],
    earliestSeq: unchanged ? null : 2,
    latestSeq: 2,
    hasMoreBefore: false,
    totalItems: 1,
    running,
    transport: { mode: unchanged ? 'unchanged' : 'remote-projected', compressed: false, wireBytes: 10, durationMs: 1 },
  }
}

class FakeEngine {
  readonly hosts: SshHostSummary[]
  handler: (alias: string, command: string, options?: StreamExecOptions) => Promise<StreamExecResult>

  constructor(hosts: SshHostSummary[], handler: (alias: string, command: string, options?: StreamExecOptions) => Promise<StreamExecResult>) {
    this.hosts = hosts
    this.handler = handler
  }

  list(): SshHostSummary[] { return this.hosts }
  find(alias: string): SshHostSummary | undefined { return this.hosts.find(h => h.alias === alias) }
  async execStream(alias: string, command: string, options?: StreamExecOptions): Promise<StreamExecResult> {
    return this.handler(alias, command, options)
  }
}

class FakeStream implements RemoteProjectsStreamConnection {
  onOpen: (() => void) | undefined
  onFrame: ((frame: RemoteProjectsServerFrame) => void) | undefined
  onClose: ((reason?: string) => void) | undefined
  sent: RemoteProjectsClientFrame[] = []
  open = true
  closed = false

  emitOpen(): void { this.open = true; this.onOpen?.() }
  emitFrame(frame: RemoteProjectsServerFrame): void { this.onFrame?.(frame) }
  emitClose(reason?: string): void { this.open = false; this.closed = true; this.onClose?.(reason) }
  send(frame: RemoteProjectsClientFrame): boolean {
    if (!this.open || this.closed) return false
    this.sent.push(frame)
    return true
  }
  isOpen(): boolean { return this.open && !this.closed }
  close(): void { this.closed = true; this.open = false }
}

function makeDeviceSnapshot(alias: string, sessions: RemoteSessionSummary[]): RemoteDeviceSnapshot {
  const project: RemoteProjectSummary = {
    id: 'ws-1',
    alias,
    path: '/srv/demo-app',
    title: 'demo-app',
    manual: false,
    sessions,
  }
  return {
    alias,
    host: alias + '.lan',
    user: 'zcl',
    port: 22,
    enabled: true,
    status: 'online',
    dshAvailable: true,
    stale: false,
    projects: [project],
    ungroupedSessions: [],
  }
}

function makeControllerApi(devices: RemoteDeviceSnapshot[]): RemoteProjectsApi & { stream: FakeStream; syncImpl?: () => Promise<RemoteDeviceSnapshot[]> } {
  const stream = new FakeStream()
  return {
    stream,
    async listRemoteProjects() {
      return { devices, config: { version: 1, devices: devices.map(d => ({ alias: d.alias, enabled: true, pinnedProjects: [] })) } }
    },
    async syncRemoteProjects() {
      if (this.syncImpl !== undefined) return { devices: await this.syncImpl() }
      return { devices }
    },
    async patchRemoteDeviceConfig(patch) {
      const device = { alias: patch.alias, enabled: patch.enabled ?? true, pinnedProjects: [] }
      return { device, devices, config: { version: 1, devices: [device] } }
    },
    async addRemotePinnedProject(alias) {
      const device = { alias, enabled: true, pinnedProjects: [] }
      return { device, devices, config: { version: 1, devices: [device] } }
    },
    async removeRemotePinnedProject(alias) {
      const device = { alias, enabled: true, pinnedProjects: [] }
      return { device, devices, config: { version: 1, devices: [device] } }
    },
    async readRemoteSession(params) {
      return sessionPage(params.alias, params.sessionId, false)
    },
    openRemoteProjectsStream() { return stream },
  }
}

function createController(api: RemoteProjectsApi): RemoteProjectsController {
  const ctrl = new RemoteProjectsController(api, { selectPanel: () => undefined, openSshPanel: () => undefined })
  disposers.push(() => ctrl.dispose())
  return ctrl
}

function summaryRunning(ctrl: RemoteProjectsController, alias: string, sessionId: string): boolean | undefined {
  const dev = ctrl.getSnapshot().devices.find(d => d.alias === alias)
  return dev?.projects.flatMap(p => p.sessions).find(s => s.id === sessionId)?.running
}

class FakeChannel extends EventEmitter {
  readonly stderr = new EventEmitter()
  signal(): void {}
  end(): void {}
  close(): void {}
  destroy(): void {}
}

function streamPoolEngine(client: unknown): PoolEngine {
  const record: PoolRecord = {
    client: client as Client,
    hops: [],
    idleAt: Date.now(),
    pinned: false,
    broken: false,
    inFlight: 0,
  }
  return {
    store: {},
    opts: { ...DEFAULTS },
    pool: new Map<string, PoolRecord>([['h', record]]),
    acquireQueue: new Map<string, Promise<PoolRecord>>(),
  } as unknown as PoolEngine
}

describe('recent ssh bug-fix properties (2026-12-18 to 2026-12-19)', () => {
  it.runIf(process.platform !== 'win32')('operator resolving orphaned turn liveness across host bridge states gets exact running flags on summaries and pages', async () => {
    // Given a seeded remote home with one open turn and one closed turn, and a controllable host bridge flag
    const remoteDsh = makeTempDir('dsh-rp-pbt-orphan-remote-')
    const localState = makeTempDir('dsh-rp-pbt-orphan-local-')
    const openId = 'session-open-001'
    const closedId = 'session-closed-01'
    seedSessionFixture(remoteDsh, openId, true)
    seedSessionFixture(remoteDsh, closedId, false)
    const socketPath = join(remoteDsh, 'dsh-ssh-host-turn.sock')
    const socketServer = createServer((socket) => {
      socket.setEncoding('utf8')
      let buffer = ''
      socket.on('data', (chunk: string) => {
        buffer += chunk
        if (!buffer.includes('\n')) return
        try {
          const request = JSON.parse(buffer.split('\n')[0]!) as { op?: string }
          if (request.op === 'hello') socket.write(JSON.stringify({ type: 'ready', pid: 1 }) + '\n')
          else if (request.op === 'list-presets') socket.end(JSON.stringify({ type: 'presets', presets: [] }) + '\n')
          else socket.destroy()
        } catch {
          socket.destroy()
        }
      })
    })
    await new Promise<void>(resolve => socketServer.listen(socketPath, resolve))
    disposers.push(() => { if (socketServer.listening) socketServer.close() })
    let bridgeAlive = true
    const engine = new FakeEngine([hostSummary('lab1')], async (_alias, _command, opts) => {
      if (opts?.stdin === undefined) {
        return streamResult({ stdout: Buffer.from(JSON.stringify({ ok: true, sessions: [], signalled: [] }) + '\n', 'utf8') })
      }
      const stdin = String(opts?.stdin ?? '')
      if (stdin.startsWith('const __INPUT__')) return runNodeStdin(stdin)
      if (stdin.startsWith('{"op":')) {
        if (!bridgeAlive) {
          return streamResult({ success: false, exitCode: 42, stderr: 'DSH_SSH_HOST_TURN_UNAVAILABLE:ENOENT' })
        }
        return streamResult({ stdout: Buffer.from(JSON.stringify({ type: 'accepted-cancel' }) + '\n') })
      }
      return streamResult({ success: false, exitCode: 1 })
    })
    const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
    store.patchDevice({ alias: 'lab1', enabled: true, dshHome: remoteDsh })
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
    disposers.push(() => manager.dispose())

    // When syncing while the bridge is unavailable, open log turns are reported idle in summaries and pages
    await new Promise<void>(resolve => socketServer.close(() => resolve()))
    const deadSnap = await manager.syncDevice('lab1', { force: true })
    expect(deadSnap.hostTurnAvailable).toBe(false)
    expect(deadSnap.projects.flatMap(p => p.sessions).find(s => s.id === openId)?.running).toBe(false)
    expect(deadSnap.projects.flatMap(p => p.sessions).find(s => s.id === closedId)?.running).toBe(false)
    expect((await manager.readSession({ alias: 'lab1', sessionId: openId, limit: 20 })).running).toBe(false)

    // When the bridge recovers and a sync confirms it alive, the still-open log turn is reported running again
    bridgeAlive = true
    await new Promise<void>(resolve => socketServer.listen(socketPath, resolve))
    const aliveSnap = await manager.syncDevice('lab1', { force: true })
    expect(aliveSnap.hostTurnAvailable).toBe(true)
    expect(aliveSnap.projects.flatMap(p => p.sessions).find(s => s.id === openId)?.running).toBe(true)
    expect(aliveSnap.projects.flatMap(p => p.sessions).find(s => s.id === closedId)?.running).toBe(false)
    expect((await manager.readSession({ alias: 'lab1', sessionId: openId, limit: 20 })).running).toBe(true)

    // Then when the bridge dies again and cancel confirms it is unavailable, summaries and pages settle idle without log change
    bridgeAlive = false
    await new Promise<void>(resolve => socketServer.close(() => resolve()))
    await expect(manager.cancelRemoteSession('lab1', openId)).rejects.toThrow('remote DSH host is not running')
    expect(manager.listDevices()[0]?.projects.flatMap(p => p.sessions).find(s => s.id === openId)?.running).toBe(false)
    expect((await manager.readSession({ alias: 'lab1', sessionId: openId, limit: 20 })).running).toBe(false)
  })

  it('operator running a local fallback turn on a bridge-dead device keeps running until cancel then settles idle', async () => {
    // Given a device whose host bridge is unavailable and whose log holds an open turn
    const remoteDsh = makeTempDir('dsh-rp-pbt-cancel-remote-')
    const localState = makeTempDir('dsh-rp-pbt-cancel-local-')
    const sessionId = 'session-cancel-01'
    seedSessionFixture(remoteDsh, sessionId, true)
    let markStreamActive!: () => void
    const streamActive = new Promise<void>((resolve) => { markStreamActive = resolve })
    const engine = new FakeEngine([hostSummary('lab1')], async (_alias, _command, opts) => {
      if (opts?.stdin === undefined) {
        return streamResult({ stdout: Buffer.from(JSON.stringify({ ok: true, sessions: [], signalled: [] }) + '\n', 'utf8') })
      }
      const stdin = String(opts?.stdin ?? '')
      if (stdin.startsWith('const __INPUT__')) return runNodeStdin(stdin)
      if (stdin.startsWith('{"op":')) {
        return streamResult({ success: false, exitCode: 42, stderr: 'DSH_SSH_HOST_TURN_UNAVAILABLE:ENOENT' })
      }
      markStreamActive()
      opts?.onStdout?.(Buffer.from(JSON.stringify({ type: 'session', sessionId }) + '\n', 'utf8'))
      return new Promise<StreamExecResult>((resolve) => {
        opts?.signal?.addEventListener('abort', () => {
          resolve(streamResult({ success: false, cancelled: true, exitCode: null, error: 'cancelled' }))
        }, { once: true })
      })
    })
    const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
    store.patchDevice({ alias: 'lab1', enabled: true, dshHome: remoteDsh })
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
    disposers.push(() => manager.dispose())
    await manager.syncDevice('lab1', { force: true })

    // When a fallback turn starts and is cancelled mid-stream
    let runId = ''
    const frames: RemoteProjectsServerFrame[] = []
    const turn = manager.runRemoteTurn(
      { requestId: 'req-pbt-cancel', alias: 'lab1', cwd: '/srv/demo-app', sessionId, prompt: 'keep going' },
      (frame) => {
        frames.push(frame)
        if (frame.type === 'turn_started') runId = frame.runId
      },
    )
    await streamActive
    expect((await manager.readSession({ alias: 'lab1', sessionId, limit: 20 })).running).toBe(true)
    expect(manager.cancelTurn(runId)).toBe(true)
    await turn

    // Then the cancelled turn settles the orphaned log turn to idle
    expect(frames.some(f => f.type === 'turn_done' && f.cancelled === true)).toBe(true)
    expect((await manager.readSession({ alias: 'lab1', sessionId, limit: 20 })).running).toBe(false)
  })

  it.runIf(process.platform !== 'win32')('operator watching an unchanged open log turn receives an empty running=false delta when the host bridge dies', async () => {
    // Given a synced device whose host bridge is alive and a watcher on an open log turn
    const remoteDsh = makeTempDir('dsh-rp-pbt-watch-remote-')
    const localState = makeTempDir('dsh-rp-pbt-watch-local-')
    const sessionId = 'session-watch-001'
    seedSessionFixture(remoteDsh, sessionId, true)
    const socketPath = join(remoteDsh, 'dsh-ssh-host-turn.sock')
    const socketServer = createServer((socket) => {
      socket.setEncoding('utf8')
      let buffer = ''
      socket.on('data', (chunk: string) => {
        buffer += chunk
        if (!buffer.includes('\n')) return
        try {
          const request = JSON.parse(buffer.split('\n')[0]!) as { op?: string }
          if (request.op === 'hello') socket.write(JSON.stringify({ type: 'ready', pid: 1 }) + '\n')
          else if (request.op === 'list-presets') socket.end(JSON.stringify({ type: 'presets', presets: [] }) + '\n')
          else socket.destroy()
        } catch {
          socket.destroy()
        }
      })
    })
    await new Promise<void>(resolve => socketServer.listen(socketPath, resolve))
    disposers.push(() => { if (socketServer.listening) socketServer.close() })
    const engine = new FakeEngine([hostSummary('lab1')], async (_alias, _command, opts) => {
      const stdin = String(opts?.stdin ?? '')
      if (stdin.startsWith('const __INPUT__')) return runNodeStdin(stdin)
      if (stdin.startsWith('{"op":')) {
        return streamResult({ success: false, exitCode: 42, stderr: 'DSH_SSH_HOST_TURN_UNAVAILABLE:ENOENT' })
      }
      return streamResult({ success: false, exitCode: 1 })
    })
    const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
    store.patchDevice({ alias: 'lab1', enabled: true, dshHome: remoteDsh })
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, {
      store,
      watchActiveIntervalMs: 20,
      watchIdleIntervalMs: 20,
    })
    disposers.push(() => manager.dispose())
    const received: RemoteProjectsServerFrame[] = []
    await manager.syncDevice('lab1', { force: true })
    await manager.startWatch('w-pbt-orphan', { alias: 'lab1', sessionId, limit: 20 }, frame => received.push(frame))
    const initial = received.find(f => f.type === 'snapshot')
    expect(initial?.type === 'snapshot' && initial.page.running).toBe(true)

    // When the host bridge dies and a cancel confirms it is unavailable
    await new Promise<void>(resolve => socketServer.close(() => resolve()))
    await expect(manager.cancelRemoteSession('lab1', sessionId)).rejects.toThrow('remote DSH host is not running')

    // Then the watcher receives an unchanged delta carrying running=false and empty items
    const deadline = Date.now() + 3000
    while (!received.some(f => f.type === 'delta' && f.running === false) && Date.now() < deadline) {
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    const idleDelta = received.find(f => f.type === 'delta' && f.running === false)
    expect(idleDelta?.type === 'delta' && idleDelta.items).toEqual([])
    manager.stopWatch('w-pbt-orphan')
  })

  it.runIf(process.platform !== 'win32')('operator streaming silent host bridge turns receives heartbeats only while unfinished and never after done', async () => {
    // Given a host bridge with a manually finished session controller and a short heartbeat interval
    const dir = makeTempDir('dsh-host-turn-pbt-hb-')
    const socketPath = join(dir, 'host-turn.sock')
    const listeners = new Set<(...args: unknown[]) => void>()
    let promptShouldReject = false
    const ctx = {
      get(name: string) {
        if (name !== 'sessionController') return undefined
        return {
          async state() { return { running: false } },
          async prompt() {
            if (promptShouldReject) throw new Error('prompt rejected by host')
            return { accepted: true }
          },
        }
      },
      on(event: string, listener: (...args: unknown[]) => void) {
        if (event === 'session/event') listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }
    const server = startHostTurnServer(ctx, { socketPath, heartbeatMs: 15 })
    if (server === undefined) throw new Error('host turn server did not start')
    disposers.push(() => server.close())
    await server.ready

    const collect = (request: unknown, onFrame?: (r: HostTurnResponse) => void): Promise<HostTurnResponse[]> => new Promise((resolve, reject) => {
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
          if (line !== '') {
            const parsed = JSON.parse(line) as HostTurnResponse
            out.push(parsed)
            onFrame?.(parsed)
          }
          nl = buffer.indexOf('\n')
        }
      })
      conn.on('end', () => resolve(out))
      conn.on('close', () => resolve(out))
      conn.on('error', reject)
    })

    // When a silent turn runs until heartbeat frames arrive and then completes
    let beatResolve: (() => void) | undefined
    const firstBeat = new Promise<void>((resolve) => { beatResolve = resolve })
    let beatCount = 0
    const pending = collect(
      { op: 'prompt', requestId: 'req-hb-pbt-1', sessionId: 's-hb-1', cwd: '/srv/app', prompt: 'wait', mode: 'queue', stream: true },
      (r) => {
        if (r.type === 'heartbeat') {
          beatCount += 1
          if (beatCount >= 2) beatResolve?.()
        }
      },
    )
    await firstBeat
    for (const listener of listeners) {
      listener({ id: 's-hb-1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    }
    const responses = await pending

    // Then heartbeats arrived during the silent window and stopped once done was emitted
    const types = responses.map(r => r.type)
    expect(types[0]).toBe('accepted')
    expect(types.filter(t => t === 'heartbeat').length).toBeGreaterThanOrEqual(2)
    expect(types.at(-1)).toBe('done')
    expect(types.indexOf('done')).toBe(types.lastIndexOf('heartbeat') + 1)

    // When a prompt fails before acceptance, an error frame ends the stream with no heartbeat frames
    promptShouldReject = true
    const failed = await collect({ op: 'prompt', requestId: 'req-hb-pbt-2', sessionId: 's-hb-1', cwd: '/srv/app', prompt: 'fail', mode: 'queue', stream: true })
    expect(failed.some(r => r.type === 'heartbeat')).toBe(false)
    expect(failed.at(-1)).toEqual({ type: 'error', error: 'prompt rejected by host' })
  })

  it('operator parsing launcher heartbeat lines ignores them without disturbing session or final events', () => {
    // Given batches mixing real session frames with varying heartbeat, unknown-type and invalid lines
    const gen = {
      generate(rng: Prng) {
        const count = rng.int(2, 20)
        const items: Array<{ raw: string; expected: Record<string, unknown> | undefined }> = []
        for (let i = 0; i < count; i += 1) {
          if (i === 0) {
            const sid = 'sess-first-' + rng.int(1, 999999)
            items.push({ raw: JSON.stringify({ type: rng.pick(['session', 'start', 'started']), sessionId: sid }), expected: { sessionId: sid, event: { kind: 'session', sessionId: sid } } })
          } else {
            const kind = rng.int(0, 3)
            if (kind === 0) items.push({ raw: JSON.stringify({ type: 'heartbeat', seq: rng.int(0, 99999) * 100 + i }), expected: undefined })
            else if (kind === 1) items.push({ raw: 'not-json-{' + i + '-' + rng.int(0, 9999), expected: undefined })
            else if (kind === 2) items.push({ raw: JSON.stringify({ type: 'unknown_hb_' + i + '_' + rng.int(0, 999), text: 'x' }), expected: undefined })
            else { const sid = 'sess-' + i + '-' + rng.int(1, 999999); items.push({ raw: JSON.stringify({ type: 'session', session_id: sid }), expected: { sessionId: sid, event: { kind: 'session', sessionId: sid } } }) }
          }
        }
        return items
      },
    }
    // When every line is parsed by real SUT parseHeadlessEventLine
    const report = forAll(gen, (items) => {
      const raws = items.map(x => x.raw)
      // Then lines are never constant duplicates and each matches the exact independent oracle
      expect(new Set(raws).size).toBe(raws.length)
      for (const item of items) expect(parseHeadlessEventLine(item.raw)).toEqual(item.expected)
    }, { seed: 0x5b601, runs: 200 })
    expect(report.passed).toBe(200)
  })

  it('operator building sdk-preset turn commands and stdin gets sdk-preset launcher and lossless config and images', () => {
    // Given arbitrary valid turn inputs, Unicode prompts and raster images
    const gen = {
      generate(rng: Prng) {
        const cwd = rng.pick(['/srv/app', '/srv/project dir', '~/code/项目', "/srv/it's ok"])
        const sessionId = rng.bool(0.8) ? 'session-' + rng.int(1, 99999) : undefined
        const dshBin = rng.bool(0.5) ? '/opt/dsh/bin/dsh' : undefined
        const dshHome = rng.bool(0.5) ? '/home/zcl/.dsh' : undefined
        const permissionMode = rng.pick(['read-only', 'workspace-write', 'danger-full-access', undefined] as const)
        const provider = rng.pick(['anthropic', 'magpie-anthropic', 'deepseek'])
        const model = rng.pick(['claude-4', 'kimi/kimi-1218-preview', 'deepseek-chat'])
        const reasoningEffort = rng.pick(['low', 'high', 'max', undefined] as const)
        const agentPreset = rng.pick(['liangshen', 'standard', undefined] as const)
        const input: RemoteTurnCommandInput = {
          cwd,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(dshBin !== undefined ? { dshBin } : {}),
          ...(dshHome !== undefined ? { dshHome } : {}),
          ...(permissionMode !== undefined ? { permissionMode } : {}),
          provider,
          model,
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          ...(agentPreset !== undefined ? { agentPreset } : {}),
        }
        const prompt = rng.pick(['你好，梁神', 'run tests && echo "ok"', "it's fine", 'line1\nline2'])
        const imageCount = rng.int(0, 3)
        const images: RemoteTurnImageInput[] = []
        for (let i = 0; i < imageCount; i += 1) {
          images.push({
            mediaType: rng.pick(['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const),
            data: Buffer.from([rng.int(1, 255), rng.int(0, 255), rng.int(0, 255)]),
            ...(rng.bool(0.5) ? { name: '  shot-' + i + '.png  ' } : {}),
          })
        }
        return { input, prompt, images }
      },
    }
    // When building the command and stdin payload
    const report = forAll(gen, ({ input, prompt, images }) => {
      const command = buildRemoteTurnCommand(input)
      const stdin = buildRemoteTurnStdin(input, prompt, images)
      const payload = JSON.parse(stdin) as {
        prompt: string
        images: Array<{ type: string; mediaType: string; data: string; name?: string }>
        config: Record<string, string>
      }
      // Then the command launches the embedded node launcher rather than headless one-shot, and config round-trips
      expect(command.startsWith('sh -c ')).toBe(true)
      expect(command).not.toContain('--profile headless')
      expect(payload.prompt).toBe(prompt)
      expect(payload.config.cwd).toBe(input.cwd.trim())
      expect(payload.config.provider).toBe(input.provider)
      expect(payload.config.model).toBe(input.model)
      expect(payload.config.sessionId).toBe(input.sessionId)
      expect(payload.config.permissionMode).toBe(input.permissionMode)
      expect(payload.config.agentPreset).toBe(input.agentPreset)
      expect(payload.config.reasoningEffort).toBe(input.reasoningEffort)
      expect(payload.images).toHaveLength(images.length)
      for (let i = 0; i < images.length; i += 1) {
        expect(payload.images[i]?.type).toBe('image')
        expect(payload.images[i]?.mediaType).toBe(images[i]?.mediaType)
        expect(Buffer.from(payload.images[i]?.data ?? '', 'base64').equals(images[i]?.data ?? Buffer.alloc(0))).toBe(true)
        expect(payload.images[i]?.name).toBe(images[i]?.name?.trim() || undefined)
      }
    }, { seed: 0x5b602, runs: 250 })
    expect(report.passed).toBe(250)

    // And invalid or empty inputs are refused before any command runs
    expect(() => buildRemoteTurnStdin({ cwd: '/srv/app' }, '   ', [])).toThrow('prompt cannot be empty')
    expect(() => buildRemoteTurnStdin({ cwd: '/srv/app', permissionMode: 'root' }, 'hi')).toThrow('unsupported permissionMode')
    expect(() => buildRemoteTurnStdin({ cwd: '/srv/app' }, 'hi', [{ mediaType: 'text/plain' as never, data: Buffer.from('x') }])).toThrow('unsupported prompt image media type')
  })

  it('operator evaluating sdk-preset version ranges matches comparator semantics on supported comparators', () => {
    // Given versions and comparator ranges built from >=, >, <=, <, = and || clauses
    const gen = {
      generate(rng: Prng) {
        const version = rng.pick(['0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.3.0', '0.3.1', '0.4.0-rc.1', '0.4.0', '1.0.0'])
        const atoms = ['>=0.3.0-rc.4', '>0.3.0-rc.4', '<=0.3.0', '<0.4.0', '=0.3.0', '>=0.3.0']
        const clauseCount = rng.int(1, 2)
        const clauses: string[] = []
        for (let i = 0; i < clauseCount; i += 1) {
          const parts: string[] = []
          const partCount = rng.int(1, 2)
          for (let j = 0; j < partCount; j += 1) parts.push(rng.pick(atoms))
          clauses.push(parts.join(' '))
        }
        return { version, range: clauses.join(' || ') }
      },
    }
    // When comparing satisfiesDshVersionRange against an independent comparator evaluator
    const parseVer = (raw: string): [number, number, number, string | null] => {
      const m = raw.match(/^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/)!
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? null]
    }
    const cmpVer = (a: string, b: string): number => {
      const pa = parseVer(a)
      const pb = parseVer(b)
      for (let i = 0; i < 3; i += 1) {
        if (pa[i] !== pb[i]) return (pa[i] as number) < (pb[i] as number) ? -1 : 1
      }
      if (pa[3] === null && pb[3] === null) return 0
      if (pa[3] === null) return 1
      if (pb[3] === null) return -1
      return pa[3] < pb[3] ? -1 : pa[3] > pb[3] ? 1 : 0
    }
    const report = forAll(gen, ({ version, range }) => {
      const expected = range.split('||').some(clause => clause.trim().split(/\s+/).every((part) => {
        const m = part.match(/^(>=|<=|>|<|=)(.+)$/)!
        const c = cmpVer(version, m[2]!)
        if (m[1] === '>=') return c >= 0
        if (m[1] === '<=') return c <= 0
        if (m[1] === '>') return c > 0
        if (m[1] === '<') return c < 0
        return c === 0
      }))
      // Then the comparator verdict matches the independent reference
      expect(satisfiesDshVersionRange(version, range)).toBe(expected)
    }, { seed: 0x5b603, runs: 300 })
    expect(report.passed).toBe(300)
  })

  it('operator experiencing send failures keeps composer errors across background snapshots until dismissed or retried', async () => {
    // Given an open remote session whose prompt send fails
    const api = makeControllerApi([makeDeviceSnapshot('macbook', [sessionSummary('sess-1', false)])])
    const ctrl = createController(api)
    await ctrl.loadDevices({ syncStale: false })
    ctrl.openRemoteSession({ alias: 'macbook', projectPath: '/srv/demo-app', projectTitle: 'demo-app', sessionId: 'sess-1' })
    api.stream.emitOpen()
    ctrl.setDraftPrompt('还没搞定吗？')
    ctrl.sendPrompt()

    // When turn_done reports failure and background snapshots/deltas arrive
    api.stream.emitFrame({ type: 'turn_done', requestId: 'req-1', runId: 'run-1', alias: 'macbook', sessionId: 'sess-1', ok: false, error: 'preset liangshen failed', durationMs: 5 })
    expect(ctrl.getSnapshot().activeSession?.error).toBe('preset liangshen failed')
    expect(ctrl.getSnapshot().activeSession?.draftPrompt).toBe('还没搞定吗？')
    api.stream.emitFrame({ type: 'snapshot', page: sessionPage('macbook', 'sess-1', false) })
    expect(ctrl.getSnapshot().activeSession?.error).toBe('preset liangshen failed')
    api.stream.emitFrame({
      type: 'delta',
      alias: 'macbook',
      sessionId: 'sess-1',
      items: [],
      latestSeq: 2,
      running: false,
      transport: { mode: 'unchanged', compressed: false, wireBytes: 0, durationMs: 1 },
    })
    expect(ctrl.getSnapshot().activeSession?.error).toBe('preset liangshen failed')

    // Then clearError dismisses the error, and a subsequent failure is cleared by a new send
    ctrl.clearError()
    expect(ctrl.getSnapshot().activeSession?.error).toBeNull()
    ctrl.sendPrompt('retry once')
    api.stream.emitFrame({ type: 'turn_done', requestId: 'req-2', runId: 'run-2', alias: 'macbook', sessionId: 'sess-1', ok: false, error: 'second failure', durationMs: 5 })
    expect(ctrl.getSnapshot().activeSession?.error).toBe('second failure')
    ctrl.sendPrompt('retry twice')
    expect(ctrl.getSnapshot().activeSession?.error).toBeNull()
  })

  it('operator keeping sidebar spinner in sync with live turns sees running mirror across start, lagging sync, failure and completion', async () => {
    // Given a sidebar device list with one idle session and an open controller on that session
    const initial = makeDeviceSnapshot('macbook', [sessionSummary('sess-1', false)])
    const api = makeControllerApi([initial])
    const ctrl = createController(api)
    await ctrl.loadDevices({ syncStale: false })
    ctrl.openRemoteSession({ alias: 'macbook', projectPath: '/srv/demo-app', projectTitle: 'demo-app', sessionId: 'sess-1' })
    api.stream.emitOpen()
    expect(summaryRunning(ctrl, 'macbook', 'sess-1')).toBe(false)

    // When a prompt turn starts, the device summary immediately mirrors running=true
    ctrl.sendPrompt('run tests')
    expect(ctrl.getSnapshot().activeSession?.streamingTurn?.requestId).toBe('req-1')
    expect(summaryRunning(ctrl, 'macbook', 'sess-1')).toBe(true)

    // When a lagging device sync returns running=false mid-turn, applyDevices restores running=true
    api.syncImpl = async () => [makeDeviceSnapshot('macbook', [sessionSummary('sess-1', false)])]
    await ctrl.syncDevices({ alias: 'macbook' })
    expect(summaryRunning(ctrl, 'macbook', 'sess-1')).toBe(true)

    // When the turn fails, both active state and device summary clear running
    api.stream.emitFrame({ type: 'error', requestId: 'req-1', error: 'remote turn failed' })
    expect(ctrl.getSnapshot().activeSession?.streamingTurn).toBeNull()
    expect(summaryRunning(ctrl, 'macbook', 'sess-1')).toBe(false)

    // When a new draft's first turn receives turn_started then a session turn_event, spinner follows the live turn
    ctrl.startNewRemoteSession({ alias: 'macbook', projectPath: '/srv/demo-app', projectTitle: 'demo-app' })
    ctrl.sendPrompt('first draft prompt')
    expect(ctrl.getSnapshot().activeSession?.streamingTurn?.requestId).toBe('req-2')
    api.stream.emitFrame({ type: 'turn_started', requestId: 'req-2', runId: 'run-2', alias: 'macbook', cwd: '/srv/demo-app' })
    api.stream.emitFrame({
      type: 'turn_event',
      runId: 'run-2',
      alias: 'macbook',
      sessionId: 'sess-new-1',
      event: { kind: 'session', sessionId: 'sess-new-1' },
    })
    expect(ctrl.getSnapshot().activeSession?.sessionId).toBe('sess-new-1')
    api.syncImpl = async () => [makeDeviceSnapshot('macbook', [sessionSummary('sess-new-1', false)])]
    await ctrl.syncDevices({ alias: 'macbook' })
    expect(summaryRunning(ctrl, 'macbook', 'sess-new-1')).toBe(true)

    // When the draft turn fails, the sidebar summary clears running
    api.stream.emitFrame({ type: 'turn_done', requestId: 'req-2', runId: 'run-2', alias: 'macbook', sessionId: 'sess-new-1', ok: false, error: 'boom', durationMs: 3 })
    expect(summaryRunning(ctrl, 'macbook', 'sess-new-1')).toBe(false)

    // When a stream disconnect interrupts a live turn, the spinner stays until watch confirms settlement
    ctrl.sendPrompt('third prompt')
    expect(summaryRunning(ctrl, 'macbook', 'sess-new-1')).toBe(true)
    api.stream.emitClose('socket lost')
    expect(summaryRunning(ctrl, 'macbook', 'sess-new-1')).toBe(true)

    // Then an authoritative device sync confirming the turn finished clears the sidebar spinner
    api.syncImpl = async () => [makeDeviceSnapshot('macbook', [sessionSummary('sess-new-1', false)])]
    await ctrl.syncDevices({ alias: 'macbook' })
    expect(summaryRunning(ctrl, 'macbook', 'sess-new-1')).toBe(false)
  })

  it('operator computing sidebar menu frames gets bounded integer geometry across arbitrary viewports and sidebars', () => {
    // Given arbitrary row, sidebar and viewport geometries
    const gen = {
      generate(rng: Prng) {
        return {
          rowLeft: rng.int(-100, 2000),
          rowWidth: rng.int(0, 800),
          sidebarLeft: rng.bool(0.8) ? rng.int(-50, 500) : undefined,
          sidebarRight: rng.bool(0.8) ? rng.int(0, 1500) : undefined,
          viewportWidth: rng.int(0, 2560),
        }
      },
    }
    // When computing the menu frame
    const report = forAll(gen, (input) => {
      const frame = computeSidebarMenuFrame(input)
      // Then left and width are integers, width is positive, and the frame never exceeds the viewport's right bound
      expect(Number.isInteger(frame.left)).toBe(true)
      expect(Number.isInteger(frame.width)).toBe(true)
      expect(frame.width).toBeGreaterThanOrEqual(48)
      expect(frame.left).toBeGreaterThanOrEqual(0)
      if (input.viewportWidth >= 64) {
        expect(frame.left + frame.width).toBeLessThanOrEqual(input.viewportWidth)
      }
    }, { seed: 0x5b604, runs: 400 })
    expect(report.passed).toBe(400)
  })

  it('operator parsing jump specs, launcher status and host aliases rejects whitespace, non-integers and option-like aliases', async () => {
    // Given arbitrary strings over jump-spec, status and alias alphabets
    const gen = {
      generate(rng: Prng) {
        const alphabet = 'abcXYZ019._-:@[] \t'
        let text = ''
        const len = rng.int(0, 24)
        for (let i = 0; i < len; i += 1) text += alphabet[rng.int(0, alphabet.length - 1)]
        return text
      },
    }
    // When parsing jump specs and launcher status lines
    const report = forAll(gen, (text) => {
      const refJump = (spec: string): { host: string; port?: number; user?: string } | undefined => {
        const t = spec.trim()
        if (t === '') return undefined
        const at = t.lastIndexOf('@')
        const user = at >= 0 ? t.slice(0, at) : undefined
        const rest = at >= 0 ? t.slice(at + 1) : t
        if (rest === '') return undefined
        let host = rest; let portText: string | undefined
        if (rest.startsWith('[')) { const end = rest.indexOf(']'); if (end < 0) return undefined; host = rest.slice(1, end); const tail = rest.slice(end + 1); if (tail.startsWith(':')) portText = tail.slice(1); else if (tail !== '') return undefined }
        else { const c = rest.indexOf(':'); if (c >= 0) { host = rest.slice(0, c); portText = rest.slice(c + 1) } }
        const ws = (s: string) => Array.from(s).some(ch => ch.charCodeAt(0) <= 32)
        if (host === '' || ws(host) || (user !== undefined && ws(user))) return undefined
        let port: number | undefined
        if (portText !== undefined) { if (!/^[0-9]+$/.test(portText)) return undefined; port = Number(portText); if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined }
        return { host, ...(port !== undefined ? { port } : {}), ...(user !== undefined && user !== '' ? { user } : {}) }
      }
      const jump = parseJumpSpec(text)
      expect(jump).toEqual(refJump(text))
      const status = parseLauncherStatus('state=running pid=' + text + ' exit=' + text + ' bytes=' + text)
      for (const value of [status.pid, status.exitCode, status.bytes]) {
        if (value !== undefined) {
          expect(Number.isSafeInteger(value)).toBe(true)
        }
      }
      if (status.pid !== undefined) expect(status.pid).toBeGreaterThan(0)
      if (status.bytes !== undefined) expect(status.bytes).toBeGreaterThanOrEqual(0)
    }, { seed: 0x5b605, runs: 400 })
    expect(report.passed).toBe(400)

    // Then scientific notation, hex and unsafe integers are refused by launcher status
    expect(parseLauncherStatus('state=running pid=1e3 exit=0x10 bytes=9007199254740993')).toEqual({ state: 'running' })

    // And host alias grammar matches across target parser, settings writer and settings reader
    const aliasGen = {
      generate(rng: Prng) {
        const alphabet = 'abcXYZ019._-'
        const len = rng.int(0, 132)
        let out = ''
        for (let i = 0; i < len; i += 1) out += alphabet[rng.int(0, alphabet.length - 1)]
        return rng.bool(0.3) ? '-' + out : out
      },
    }
    const aliasReport = forAll(aliasGen, (alias) => {
      const expected = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(alias)
      expect(HOST_ALIAS_RE.test(alias)).toBe(expected)
      const target = parseSshTarget({ mode: 'direct', host: alias, agent: { kind: 'dsh' }, workspace: { kind: 'in-place', path: '/work' } })
      expect(target.ok).toBe(expected)
      expect(parseSshSettings({ defaultHost: alias }).defaultHost).toBe(expected ? alias : '')
    }, { seed: 0x5b606, runs: 300 })
    expect(aliasReport.passed).toBe(300)

    // And SshSettingsWriter.save enforces the same alias rule before mutating settings
    const mutated: unknown[] = []
    const face: SettingsFace = {
      writable: true,
      describe: () => [{ ns: 'ui-task-board-ssh', revision: 1 }],
      mutate: async (_ns, ops) => { mutated.push(ops) },
    }
    const writer = new SshSettingsWriter(() => face)
    await expect(writer.save({ defaultHost: '-bad' })).rejects.toBeInstanceOf(SshSettingsError)
    await writer.save({ defaultHost: 'build-box' })
    expect(mutated).toHaveLength(1)
  })

  it('operator streaming stderr over the byte cap gets truncated=true and bounded stderr bytes', async () => {
    // Given arbitrary stderr chunk sequences and byte caps while stdout stays small
    const gen = {
      generate(rng: Prng) {
        const chunks: Buffer[] = []
        const count = rng.int(1, 8)
        for (let i = 0; i < count; i += 1) {
          chunks.push(Buffer.from('e'.repeat(rng.int(1, 20)), 'utf8'))
        }
        return { chunks, cap: rng.int(0, 60) }
      },
    }
    // When each sequence is streamed through execStreamCommand
    const rngCases = Array.from({ length: 40 }, (_, i) => gen.generate(createPrng((0x5b607 + i * 7919) >>> 0)))
    for (const { chunks, cap } of rngCases) {
      const totalBytes = chunks.reduce((sum, c) => sum + c.length, 0)
      const channel = new FakeChannel()
      const client = { exec: (_cmd: string, cb: (err: undefined, stream: FakeChannel) => void) => { cb(undefined, channel) } }
      const pending = execStreamCommand(streamPoolEngine(client), 'h', 'cmd', { timeoutMs: 0, maxStdoutBytes: 100, maxStderrBytes: cap })
      channel.emit('data', Buffer.from('ok'))
      for (const chunk of chunks) channel.stderr.emit('data', chunk)
      channel.emit('close', 0)
      const settled = await pending
      // Then stderr bytes never exceed the cap and truncated reflects whether stderr was cut
      expect(Buffer.byteLength(settled.stderr, 'utf8')).toBe(Math.min(cap, totalBytes))
      expect(settled.truncated).toBe(totalBytes > cap)
    }
  })

  it('operator reading a store with malformed inner fields gets empty lists and an intact corrupt backup', () => {
    // Given malformed host entries that pass JSON parsing but violate stored host invariants
    const badHosts: unknown[] = [
      { alias: 'a' },
      { alias: 'a', host: 'h', user: 'u', port: 0, auth: { kind: 'agent' } },
      { alias: 'a', host: 'h', user: 'u', port: 70000, auth: { kind: 'agent' } },
      { alias: 'a', host: 'h', user: 'u', auth: { kind: 'unknown' } },
      { alias: 'a', host: 'h', user: 'u', auth: { kind: 'key', password: 42 } },
      { alias: 'a', host: 'h', user: 'u', auth: { kind: 'agent' }, tags: [1] },
      { alias: 'a', host: 'h', user: 'u', auth: { kind: 'agent' }, proxyJump: 'jump' },
    ]
    for (const entry of badHosts) {
      const dir = makeTempDir('dsh-store-pbt-')
      const file = join(dir, 'hosts.json')
      const raw = JSON.stringify({ version: 2, hosts: [entry] })
      writeFileSync(file, raw)
      const store = new HostStore(file, join(dir, 'missing-config'), createTestSecretVault())
      // When listing hosts and summaries
      const full = store.list()
      const summaries = store.listSummaries()
      // Then both return empty and the original bytes are preserved in one corrupt backup
      expect(full).toEqual([])
      expect(summaries).toEqual([])
      const backups = readdirSync(dir).filter(name => name.startsWith('hosts.json.corrupt-'))
      expect(backups).toHaveLength(1)
      expect(readFileSync(join(dir, backups[0]!), 'utf8')).toBe(raw)
    }

    // And malformed keys arrays or key entries are also quarantined instead of served
    const badKeyStores: unknown[] = [
      { version: 2, hosts: [], keys: 'not-an-array' },
      { version: 2, hosts: [], keys: [{ id: '', name: 'k' }] },
      { version: 2, hosts: [], keys: [{ id: 'k1', name: 'k', source: 'unknown' }] },
    ]
    for (const payload of badKeyStores) {
      const dir = makeTempDir('dsh-store-keys-pbt-')
      const file = join(dir, 'hosts.json')
      const raw = JSON.stringify(payload)
      writeFileSync(file, raw)
      const store = new HostStore(file, join(dir, 'missing-config'), createTestSecretVault())
      expect(store.list()).toEqual([])
      const backups = readdirSync(dir).filter(name => name.startsWith('hosts.json.corrupt-'))
      expect(backups).toHaveLength(1)
      expect(readFileSync(join(dir, backups[0]!), 'utf8')).toBe(raw)
    }

    // And valid stored hosts missing optional port/proxyJump/tags get defaults 22, [], []
    const dir = makeTempDir('dsh-store-defaults-pbt-')
    const file = join(dir, 'hosts.json')
    writeFileSync(file, JSON.stringify({
      version: 2,
      hosts: [{ alias: 'ok-host', host: 'example.lan', user: 'zcl', auth: { kind: 'agent' } }],
    }))
    const store = new HostStore(file, join(dir, 'missing-config'), createTestSecretVault())
    const summaries = store.listSummaries()
    expect(summaries).toHaveLength(1)
    expect(summaries[0]?.port).toBe(22)
    expect(summaries[0]?.proxyJump).toEqual([])
    expect(summaries[0]?.tags).toEqual([])
  })
})
