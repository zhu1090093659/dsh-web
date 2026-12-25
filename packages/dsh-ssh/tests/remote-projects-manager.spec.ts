import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import type { SshEngine, StreamExecOptions, StreamExecResult } from '../src/engine.ts'
import type { RemoteProjectsServerFrame, SshHostSummary } from '../src/protocol.ts'
import { RemoteProjectsConfigStore } from '../src/remote-projects/config-store.ts'
import { RemoteProjectsManager, type RemoteProjectsManagerOptions } from '../src/remote-projects/manager.ts'
import { ENVELOPE_PREFIX } from '../src/remote-projects/remote-scripts.ts'
import { runPosixSh } from '../../../shared/testing/posix-shell.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function seedFakeRemoteDshHome(root: string): { sessionPath: string; sessionId: string; projectPath: string } {
  const projectPath = '/srv/demo-app'
  const sessionId = 'session-remote-001'
  const storagesDir = join(root, 'storages')
  const projCacheDir = join(storagesDir, 'session_projcache', 'sessions')
  const sessionDir = join(root, 'sessions', '--srv-demo-app--', sessionId)
  mkdirSync(projCacheDir, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })

  writeFileSync(
    join(storagesDir, 'workspace.json'),
    JSON.stringify({
      unit: 'workspace',
      global: {
        initialized: true,
        workspaceIds: ['ws-1'],
        archivedSessionIds: [],
        pinnedSessionIds: [sessionId],
      },
      tables: {
        workspaces: {
          'ws-1': {
            path: projectPath,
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
    join(projCacheDir, `${sessionId}.json`),
    JSON.stringify({
      version: 7,
      record: {
        identity: { formatVersion: 4, createdAt: 1797000000000, cwd: projectPath },
        rows: {
          title: { ver: 1, seq: 10, val: 'Refactor sync pipeline' },
          sessionListMetadata: { ver: 1, seq: 10, val: { blank: false, lastPromptAt: 1797100000000 } },
          turnBoundary: { ver: 2, seq: 10, val: { openTurnStartSeq: null, lastTurn: 2 } },
          sessionStats: { ver: 1, seq: 10, val: { turns: 2, steps: 3 } },
          modelSelection: { ver: 1, seq: 10, val: { lastUsed: { provider: 'deepseek', model: 'deepseek-chat' } } },
        },
      },
    }),
  )

  const events = [
    JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1797000000000, cwd: projectPath }),
    JSON.stringify({ type: 'session/title', seq: 1, time: 1797000001000, data: { title: 'Refactor sync pipeline' } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: 1797000002000, data: { content: [{ type: 'text', text: 'Turn 1 prompt' }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 3, time: 1797000003000, data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 answer' }] } } }),
    JSON.stringify({ type: 'user/message', seq: 4, time: 1797000004000, data: { content: [{ type: 'text', text: 'Turn 2 prompt' }] } }),
    JSON.stringify({ type: 'assistant/message', seq: 5, time: 1797000005000, data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 2 answer' }] } } }),
  ].join('\n')

  const sessionPath = join(sessionDir, 'session.v4.jsonl.zstd')
  writeFileSync(sessionPath, zstdCompressSync(Buffer.from(events, 'utf8')))
  return { sessionPath, sessionId, projectPath }
}

function seedOpenRemoteTurn(root: string, sessionId: string): { sessionPath: string } {
  const sessionPath = join(root, 'sessions', '--srv-demo-app--', sessionId, 'session.v4.jsonl.zstd')
  const events = [
    JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1797000000000, cwd: '/srv/demo-app' }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: 1797000001000, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: 1797000002000, data: { content: [{ type: 'text', text: 'continue the render' }] } }),
  ].join('\n')
  writeFileSync(sessionPath, zstdCompressSync(Buffer.from(events, 'utf8')))
  writeFileSync(
    join(root, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`),
    JSON.stringify({
      version: 7,
      record: {
        identity: { formatVersion: 4, createdAt: 1797000000000, cwd: '/srv/demo-app' },
        rows: {
          title: { ver: 1, seq: 10, val: 'Continue the render' },
          sessionListMetadata: { ver: 1, seq: 10, val: { blank: false, lastPromptAt: 1797100000000 } },
          turnBoundary: { ver: 2, seq: 10, val: { openTurnStartSeq: 1, lastTurn: 1 } },
          sessionStats: { ver: 1, seq: 10, val: { turns: 1, steps: 1 } },
        },
      },
    }),
  )
  return { sessionPath }
}

function runLocalNodeScript(stdin: string | Buffer): Promise<StreamExecResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const child = spawn(process.execPath, ['-'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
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
        durationMs: Date.now() - started,
        truncated: false,
      })
    })
    child.stdin.end(stdin)
  })
}

class FakeSshEngine {
  readonly hosts: SshHostSummary[]
  execCalls = 0
  concurrentActive = 0
  maxConcurrentObserved = 0
  handler: (alias: string, command: string, options?: StreamExecOptions) => Promise<StreamExecResult>

  constructor(
    hosts: SshHostSummary[],
    handler: (alias: string, command: string, options?: StreamExecOptions) => Promise<StreamExecResult>,
  ) {
    this.hosts = hosts
    this.handler = handler
  }

  list(): SshHostSummary[] {
    return this.hosts
  }

  find(alias: string): SshHostSummary | undefined {
    return this.hosts.find(h => h.alias === alias)
  }

  async execStream(alias: string, command: string, options?: StreamExecOptions): Promise<StreamExecResult> {
    this.execCalls += 1
    this.concurrentActive += 1
    this.maxConcurrentObserved = Math.max(this.maxConcurrentObserved, this.concurrentActive)
    try {
      return await this.handler(alias, command, options)
    } finally {
      this.concurrentActive -= 1
    }
  }
}

function hostSummary(alias: string): SshHostSummary {
  return {
    alias,
    host: `${alias}.lan`,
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

function setupManager(
  engine: FakeSshEngine,
  localState: string,
  alias: string,
  dshHome: string,
  options: Omit<RemoteProjectsManagerOptions, 'store'> = {},
): { store: RemoteProjectsConfigStore; manager: RemoteProjectsManager } {
  const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
  const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store, ...options })
  manager.patchDeviceConfig({ alias, enabled: true, dshHome })
  return { store, manager }
}

describe('RemoteProjectsManager discovery, caching, and streaming', () => {
  it('operator syncing a remote host discovers workspaces, caches metadata, and uses unchanged fingerprint fast path', async () => {
    // Given a remote DSH home populated with workspaces, projcache, and zstd session logs
    const localState = makeTempDir('dsh-rp-local-')
    const remoteDsh = makeTempDir('dsh-rp-remote-')
    const { sessionId } = seedFakeRemoteDshHome(remoteDsh)

    const engine = new FakeSshEngine([hostSummary('mac')], async (_alias, _cmd, opts) => {
      return runLocalNodeScript(opts?.stdin ?? '')
    })
    const { store, manager } = setupManager(engine, localState, 'mac', remoteDsh)

    // When syncing the device twice without remote mutations
    const first = await manager.syncDevice('mac')
    const second = await manager.syncDevice('mac')

    // Then the first sync populates projects and sessions, the second preserves them via fingerprint match, and warm cache persists
    expect(first.status).toBe('online')
    expect(first.projects).toHaveLength(1)
    expect(first.projects[0]!.title).toBe('demo-app')
    expect(first.projects[0]!.sessions).toHaveLength(1)
    expect(first.projects[0]!.sessions[0]!.id).toBe(sessionId)
    expect(first.projects[0]!.sessions[0]!.title).toBe('Refactor sync pipeline')
    expect(first.projects[0]!.sessions[0]!.pinned).toBe(true)
    expect(second.fingerprint).toBe(first.fingerprint)
    expect(second.projects).toHaveLength(1)

    const reloaded = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
    const warm = reloaded.listDevices()
    expect(warm[0]!.projects).toHaveLength(1)
    expect(warm[0]!.stale).toBe(true)
    manager.dispose()
    reloaded.dispose()
  })

  it('operator triggering concurrent syncs coalesces single-flight probes and backs off offline hosts without blocking healthy peers', async () => {
    // Given two enabled hosts where one fails connection and another succeeds behind a deferred gate
    const localState = makeTempDir('dsh-rp-sf-')
    const remoteDsh = makeTempDir('dsh-rp-sf-remote-')
    seedFakeRemoteDshHome(remoteDsh)
    let clock = 10_000

    let releaseGate!: () => void
    const gate = new Promise<void>(resolve => { releaseGate = resolve })
    const engine = new FakeSshEngine([hostSummary('healthy'), hostSummary('offline')], async (alias, _cmd, opts) => {
      if (alias === 'offline') throw new Error('connect ECONNREFUSED 10.0.0.9:22')
      await gate
      return runLocalNodeScript(opts?.stdin ?? '')
    })
    const store = new RemoteProjectsConfigStore(
      join(localState, 'projects.json'),
      join(localState, 'cache.json'),
    )
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, {
      store,
      now: () => clock,
      backoffBaseMs: 5_000,
    })
    manager.patchDeviceConfig({ alias: 'healthy', enabled: true, dshHome: remoteDsh })
    manager.patchDeviceConfig({ alias: 'offline', enabled: true })

    // When firing three concurrent syncs on the healthy host and syncing the offline host
    const p1 = manager.syncDevice('healthy')
    const p2 = manager.syncDevice('healthy')
    const p3 = manager.syncDevice('healthy')
    releaseGate()
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    const callsAfterHealthy = engine.execCalls

    const failFirst = await manager.syncDevice('offline')
    const callsAfterOfflineFail = engine.execCalls
    const failBackedOff = await manager.syncDevice('offline')

    // Then concurrent syncs shared one SSH execution, and the offline host entered backoff skipping redundant SSH calls until force retry
    expect(callsAfterHealthy).toBe(1)
    expect(r1.status).toBe('online')
    expect(r2.fingerprint).toBe(r1.fingerprint)
    expect(r3.fingerprint).toBe(r1.fingerprint)
    expect(failFirst.status).toBe('offline')
    expect(failFirst.nextRetryAt).toBe(15_000)
    expect(engine.execCalls).toBe(callsAfterOfflineFail)
    expect(failBackedOff.nextRetryAt).toBe(15_000)

    clock = 11_000
    await manager.syncDevice('offline', { force: true })
    expect(engine.execCalls).toBe(callsAfterOfflineFail + 1)
    manager.dispose()
  })

  it('operator reading a session uses remote projection, unchanged fileVersion shortcut, and local LRU cache on raw-zstd fallback', async () => {
    // Given a remote host with a 4-item zstd session log
    const localState = makeTempDir('dsh-rp-sess-')
    const remoteDsh = makeTempDir('dsh-rp-sess-remote-')
    const { sessionId, sessionPath } = seedFakeRemoteDshHome(remoteDsh)
    let forceRawZstd = false

    const engine = new FakeSshEngine([hostSummary('mac')], async (_alias, _cmd, opts) => {
      if (forceRawZstd) {
        const raw = await import('node:fs').then(m => m.readFileSync(sessionPath))
        const body = JSON.stringify({
          ok: true,
          unchanged: false,
          mode: 'raw-zstd',
          fileVersion: '999:123',
          rawBase64: raw.toString('base64'),
        })
        return {
          success: true,
          exitCode: 0,
          timedOut: false,
          cancelled: false,
          stdout: Buffer.from(`${ENVELOPE_PREFIX}raw:${body}\n`, 'utf8'),
          stderr: '',
          durationMs: 5,
          truncated: false,
        }
      }
      return runLocalNodeScript(opts?.stdin ?? '')
    })
    const { manager } = setupManager(engine, localState, 'mac', remoteDsh)

    // When reading the latest 2 items remotely, polling with unchanged fileVersion, then falling back to raw-zstd and paging earlier from LRU cache
    const page1 = await manager.readSession({ alias: 'mac', sessionId, limit: 2 })
    const unchanged = await manager.readSession({
      alias: 'mac',
      sessionId,
      limit: 2,
      afterSeq: page1.latestSeq!,
      previousFileVersion: page1.fileVersion,
    })

    forceRawZstd = true
    const rawPage = await manager.readSession({ alias: 'mac', sessionId, limit: 2 })
    const callsBeforeCacheHit = engine.execCalls
    const cachedEarlier = await manager.readSession({
      alias: 'mac',
      sessionId,
      limit: 2,
      beforeSeq: rawPage.earliestSeq!,
      previousFileVersion: rawPage.fileVersion,
    })

    // Then remote projection returns the tail window, unchanged poll returns zero items, fallback decompresses locally, and earlier page hits LRU cache with zero SSH calls
    expect(page1.transport.mode).toBe('remote-projected')
    expect(page1.items.map(i => i.seq)).toEqual([4, 5])
    expect(page1.hasMoreBefore).toBe(true)

    expect(unchanged.unchanged).toBe(true)
    expect(unchanged.transport.mode).toBe('unchanged')
    expect(unchanged.items).toEqual([])

    expect(rawPage.transport.mode).toBe('local-projected')
    expect(rawPage.items.map(i => i.seq)).toEqual([4, 5])

    expect(cachedEarlier.transport.mode).toBe('cache')
    expect(cachedEarlier.transport.wireBytes).toBe(0)
    expect(cachedEarlier.items.map(i => i.seq)).toEqual([2, 3])
    expect(engine.execCalls).toBe(callsBeforeCacheHit)
    manager.dispose()
  })

  it('operator running an interactive remote turn receives streamed NDJSON chunks across split boundaries and can cancel cleanly', async () => {
    // Given a fake SSH stream emitting split NDJSON chunks for one turn and holding open for a second cancellable turn
    const localState = makeTempDir('dsh-rp-turn-')
    let mode: 'stream' | 'hang' = 'stream'
    let cancelObserved = false

    const engine = new FakeSshEngine([hostSummary('gpu1')], async (_alias, _cmd, opts) => {
      if (mode === 'stream') {
        const line1 = JSON.stringify({ type: 'session', sessionId: 'session-live-9' }) + '\n'
        const line2 = JSON.stringify({ type: 'text_delta', text: 'Hello ' }) + '\n'
        const line3 = JSON.stringify({ type: 'final', sessionId: 'session-live-9', text: 'Hello world', reason: { kind: 'completed' } }) + '\n'
        // Split line2 mid-JSON across two chunks to test line buffering.
        opts?.onStdout?.(Buffer.from(line1 + line2.slice(0, 10), 'utf8'))
        opts?.onStdout?.(Buffer.from(line2.slice(10) + line3, 'utf8'))
        return {
          success: true,
          exitCode: 0,
          timedOut: false,
          cancelled: false,
          stdout: Buffer.alloc(0),
          stderr: '',
          durationMs: 10,
          truncated: false,
        }
      }
      if (opts?.stdin === undefined) {
        return {
          success: true,
          exitCode: 0,
          timedOut: false,
          cancelled: false,
          stdout: Buffer.from(JSON.stringify({ ok: true, sessions: [], signalled: [] }) + '\n', 'utf8'),
          stderr: '',
          durationMs: 1,
          truncated: false,
        }
      }
      return new Promise<StreamExecResult>((resolve) => {
        opts?.signal?.addEventListener('abort', () => {
          cancelObserved = true
          resolve({
            success: false,
            exitCode: null,
            timedOut: false,
            cancelled: true,
            stdout: Buffer.alloc(0),
            stderr: '',
            durationMs: 5,
            truncated: false,
            error: 'command cancelled by the caller',
          })
        }, { once: true })
      })
    })

    const store = new RemoteProjectsConfigStore(
      join(localState, 'projects.json'),
      join(localState, 'cache.json'),
    )
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
    const frames: RemoteProjectsServerFrame[] = []

    // When running a streaming turn to completion, then starting a hanging turn and cancelling it
    await manager.runRemoteTurn(
      { requestId: 'req-1', alias: 'gpu1', cwd: '/srv/work', prompt: 'say hi' },
      frame => { frames.push(frame) },
    )

    mode = 'hang'
    const cancelFrames: RemoteProjectsServerFrame[] = []
    let startedRunId = ''
    const hangingTurn = manager.runRemoteTurn(
      { requestId: 'req-2', alias: 'gpu1', cwd: '/srv/work', prompt: 'long task' },
      frame => {
        cancelFrames.push(frame)
        if (frame.type === 'turn_started') startedRunId = frame.runId
      },
    )
    const cancelled = manager.cancelTurn(startedRunId)
    await hangingTurn

    // Then the first turn streamed all events cleanly and the second turn aborted cleanly
    expect(frames.some(f => f.type === 'turn_started')).toBe(true)
    expect(frames.some(f => f.type === 'turn_event' && f.event.kind === 'delta' && f.event.text === 'Hello ')).toBe(true)
    expect(frames.some(f => f.type === 'turn_done' && f.ok && f.sessionId === 'session-live-9')).toBe(true)

    expect(cancelled).toBe(true)
    expect(cancelObserved).toBe(true)
    expect(cancelFrames.some(f => f.type === 'turn_done' && f.cancelled === true)).toBe(true)
    manager.dispose()
  })

  it.runIf(process.platform !== 'win32')('operator sending a prompt to a running remote DSH host streams through the host bridge', async () => {
    // Given a remote DSH home whose owning host exposes the turn socket
    const localState = makeTempDir('dsh-rp-host-local-')
    const remoteDsh = makeTempDir('dsh-rp-host-remote-')
    seedFakeRemoteDshHome(remoteDsh)
    const socketPath = join(remoteDsh, 'dsh-ssh-host-turn.sock')
    const socketServer = createServer((socket) => {
      socket.setEncoding('utf8')
      let buffer = ''
      socket.on('data', (chunk: string) => {
        buffer += chunk
        if (!buffer.includes('\n')) return
        try {
          const request = JSON.parse(buffer.split('\n')[0]!) as { op?: string }
          if (request.op === 'hello') {
            socket.write(JSON.stringify({ type: 'ready', pid: 1 }) + '\n')
          } else if (request.op === 'list-presets') {
            socket.end(JSON.stringify({
              type: 'presets',
              presets: [{ id: 'remote-preset', name: 'Remote Preset', isDefault: true }],
            }) + '\n')
          } else {
            socket.destroy()
          }
        } catch {
          socket.destroy()
        }
      })
    })
    await new Promise<void>(resolve => socketServer.listen(socketPath, resolve))
    const captured: Array<{ command: string; stdin: string }> = []
    const engine = new FakeSshEngine([hostSummary('hostbox')], async (_alias, command, opts) => {
      const stdin = String(opts?.stdin ?? '')
      if (stdin.startsWith('const __INPUT__')) return runLocalNodeScript(stdin)
      captured.push({ command, stdin })
      const input = JSON.parse(stdin.trim().split('\n')[0]!) as { op: string; stream?: boolean }
      if (input.op === 'prompt') {
        opts?.onStdout?.(Buffer.from([
          JSON.stringify({ type: 'accepted', sessionId: 'session-host-1', started: input.stream !== false }) + '\n',
          JSON.stringify({ type: 'event', event: { kind: 'delta', text: 'from owning host' } }) + '\n',
          JSON.stringify({ type: 'done', ok: true }) + '\n',
        ].join(''), 'utf8'))
      }
      return {
        success: true,
        exitCode: 0,
        timedOut: false,
        cancelled: false,
        stdout: Buffer.alloc(0),
        stderr: '',
        durationMs: 5,
        truncated: false,
      }
    })
    const store = new RemoteProjectsConfigStore(
      join(localState, 'projects.json'),
      join(localState, 'cache.json'),
    )
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
    try {
      manager.patchDeviceConfig({ alias: 'hostbox', enabled: true, dshHome: remoteDsh })
      const snapshot = await manager.syncDevice('hostbox')
      expect(snapshot.hostTurnAvailable).toBe(true)
      expect(snapshot.hostTurnPresetsAvailable).toBe(true)
      expect(snapshot.agentPresets?.map(preset => preset.id)).toContain('remote-preset')
      const frames: RemoteProjectsServerFrame[] = []

      // When a prompt runs while the owning host is available
      await manager.runRemoteTurn(
        { requestId: 'req-host-1', alias: 'hostbox', cwd: '/srv/demo-app', prompt: 'run on host', agentPreset: 'remote-preset' },
        frame => { frames.push(frame) },
      )

      // Then the host socket bridge carries the turn instead of spawning a second headless DSH process
      expect(captured).toHaveLength(1)
      expect(captured[0]!.command).toContain('dsh-ssh-host-turn.sock')
      expect(JSON.parse(captured[0]!.stdin.trim())).toMatchObject({
        op: 'prompt',
        requestId: 'req-host-1',
        cwd: '/srv/demo-app',
        prompt: 'run on host',
        mode: 'queue',
        stream: true,
        agentPreset: 'remote-preset',
      })
      expect(frames).toContainEqual({
        type: 'turn_started',
        requestId: 'req-host-1',
        runId: expect.any(String),
        alias: 'hostbox',
        cwd: '/srv/demo-app',
        sessionId: 'session-host-1',
      })
      expect(frames).toContainEqual({
        type: 'turn_event',
        runId: expect.any(String),
        alias: 'hostbox',
        sessionId: 'session-host-1',
        event: { kind: 'delta', text: 'from owning host' },
      })
      expect(frames.at(-1)).toMatchObject({
        type: 'turn_done',
        requestId: 'req-host-1',
        sessionId: 'session-host-1',
        ok: true,
      })
    } finally {
      manager.dispose()
      await new Promise<void>(resolve => socketServer.close(() => resolve()))
    }
  })

  it.runIf(process.platform !== 'win32')('operator sending a prompt when the host bridge socket vanished falls back to an sdk-preset turn', async () => {
    // Given a snapshot that still advertised the host bridge and a socket command that reports unavailable
    const localState = makeTempDir('dsh-rp-fallback-local-')
    const remoteDsh = makeTempDir('dsh-rp-fallback-remote-')
    seedFakeRemoteDshHome(remoteDsh)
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
          else socket.destroy()
        } catch {
          socket.destroy()
        }
      })
    })
    await new Promise<void>(resolve => socketServer.listen(socketPath, resolve))
    let hostAttempts = 0
    const engine = new FakeSshEngine([hostSummary('hostbox')], async (_alias, _command, opts) => {
      const stdin = String(opts?.stdin ?? '')
      if (stdin.startsWith('const __INPUT__')) return runLocalNodeScript(stdin)
      if (stdin.startsWith('{"op":')) {
        hostAttempts += 1
        return {
          success: false,
          exitCode: 42,
          timedOut: false,
          cancelled: false,
          stdout: Buffer.alloc(0),
          stderr: 'DSH_SSH_HOST_TURN_UNAVAILABLE:ENOENT:no socket',
          durationMs: 3,
          truncated: false,
        }
      }
      opts?.onStdout?.(Buffer.from([
        JSON.stringify({ type: 'session', sessionId: 'session-headless-1' }) + '\n',
        JSON.stringify({ type: 'text_delta', text: 'fallback output' }) + '\n',
        JSON.stringify({ type: 'final', sessionId: 'session-headless-1', text: 'fallback output', reason: { kind: 'completed' } }) + '\n',
      ].join(''), 'utf8'))
      return {
        success: true,
        exitCode: 0,
        timedOut: false,
        cancelled: false,
        stdout: Buffer.alloc(0),
        stderr: '',
        durationMs: 4,
        truncated: false,
      }
    })
    const store = new RemoteProjectsConfigStore(
      join(localState, 'projects.json'),
      join(localState, 'cache.json'),
    )
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
    try {
      manager.patchDeviceConfig({ alias: 'hostbox', enabled: true, dshHome: remoteDsh })
      const snapshot = await manager.syncDevice('hostbox')
      expect(snapshot.hostTurnAvailable).toBe(true)
      const frames: RemoteProjectsServerFrame[] = []

      // When the prompt attempts the vanished host bridge before falling back
      await manager.runRemoteTurn(
        { requestId: 'req-fallback-1', alias: 'hostbox', cwd: '/srv/demo-app', prompt: 'fallback prompt' },
        frame => { frames.push(frame) },
      )

      // Then one host attempt precedes one successful sdk-preset fallback turn
      expect(hostAttempts).toBe(1)
      expect(frames).toContainEqual({
        type: 'turn_event',
        runId: expect.any(String),
        alias: 'hostbox',
        sessionId: 'session-headless-1',
        event: { kind: 'delta', text: 'fallback output' },
      })
      expect(frames.at(-1)).toMatchObject({
        type: 'turn_done',
        requestId: 'req-fallback-1',
        sessionId: 'session-headless-1',
        ok: true,
      })
    } finally {
      manager.dispose()
      await new Promise<void>(resolve => socketServer.close(() => resolve()))
    }
  })

it('operator watching an untitled active session receives tool-result backfills and running=false transition deltas', async () => {
    // Given a remote untitled session with an open turn and an assistant tool-call waiting for its result
    const remoteDsh = makeTempDir('dsh-rp-watch-remote-')
    const localState = makeTempDir('dsh-rp-watch-local-')
    const sessionId = 'session-watch-untitled'
    const sessionDir = join(remoteDsh, 'sessions', '--srv-app--', sessionId)
    mkdirSync(sessionDir, { recursive: true })
    const sessionPath = join(sessionDir, 'session.v4.jsonl.zstd')

    const baseEvents = [
      JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1797000000000, cwd: '/srv/app' }),
      JSON.stringify({ type: 'turn/start', seq: 1, time: 1797000001000, data: { turn: 1 } }),
      JSON.stringify({ type: 'user/message', seq: 2, time: 1797000002000, data: { content: 'run check' } }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 5,
        time: 1797000005000,
        data: {
          turn: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'tool-call', id: 'call_1', name: 'bash', arguments: { command: 'uptime' } }],
          },
        },
      }),
    ]
    writeFileSync(sessionPath, zstdCompressSync(Buffer.from(baseEvents.join('\n'), 'utf8')))

    const hosts = [hostSummary('lab1')]
    const engine = new FakeSshEngine(hosts, async (_alias, _cmd, opts) => runLocalNodeScript(opts?.stdin ?? ''))
    const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
    store.patchDevice({ alias: 'lab1', enabled: true, dshHome: remoteDsh })
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, {
      store,
      watchActiveIntervalMs: 30,
      watchIdleIntervalMs: 30,
    })

    const received: RemoteProjectsServerFrame[] = []
    let notify: (() => void) | undefined
    const waitForFrame = async (predicate: () => boolean): Promise<void> => {
      while (!predicate()) {
        await new Promise<void>(resolve => { notify = resolve })
      }
    }

    // When subscribing, then appending tool/result (seq 6) and later turn/end (seq 7)
    await manager.startWatch('w1', { alias: 'lab1', sessionId, limit: 20 }, (frame) => {
      received.push(frame)
      const fn = notify
      notify = undefined
      fn?.()
    })

    const snap = received.find(f => f.type === 'snapshot')
    expect(snap?.type === 'snapshot' && snap.page.running).toBe(true)
    expect(snap?.type === 'snapshot' && snap.page.latestSeq).toBe(5)

    const withToolResult = [
      ...baseEvents,
      JSON.stringify({
        type: 'tool/result',
        seq: 6,
        time: 1797000006000,
        data: { message: { role: 'tool', toolCallId: 'call_1', content: 'up 10 days' } },
      }),
    ]
    writeFileSync(sessionPath, zstdCompressSync(Buffer.from(withToolResult.join('\n'), 'utf8')))
    await waitForFrame(() => received.some(f => f.type === 'delta' && f.items.some(i => i.seq === 5)))

    const withTurnEnd = [
      ...withToolResult,
      JSON.stringify({ type: 'turn/end', seq: 7, time: 1797000007000, data: { turn: 1 } }),
    ]
    writeFileSync(sessionPath, zstdCompressSync(Buffer.from(withTurnEnd.join('\n'), 'utf8')))
    await waitForFrame(() => received.some(f => f.type === 'delta' && f.running === false))

    // Then the first delta delivers backfilled tool output on seq 5 and the second delivers running=false
    const toolDelta = received.find(f => f.type === 'delta' && f.items.some(i => i.seq === 5))
    expect(toolDelta?.type === 'delta' && toolDelta.items[0]?.toolCalls?.[0]?.output).toBe('up 10 days')
    expect(toolDelta?.type === 'delta' && toolDelta.latestSeq).toBe(6)
    const endDelta = received.find(f => f.type === 'delta' && f.running === false)
    expect(endDelta?.type === 'delta' && endDelta.latestSeq).toBe(7)

    manager.dispose()
  })

  it.runIf(process.platform !== 'win32')('operator watching a remote turn whose host bridge died sees the session settle to idle without a log change', async () => {
    // Given a synced device whose host bridge was alive and a session log holding an open turn
    const remoteDsh = makeTempDir('dsh-rp-orphan-remote-')
    const localState = makeTempDir('dsh-rp-orphan-local-')
    const { sessionId } = seedFakeRemoteDshHome(remoteDsh)
    seedOpenRemoteTurn(remoteDsh, sessionId)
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
    const engine = new FakeSshEngine([hostSummary('lab1')], async (_alias, _command, opts) => {
      const stdin = String(opts?.stdin ?? '')
      if (stdin.startsWith('const __INPUT__')) return runLocalNodeScript(stdin)
      if (stdin.startsWith('{"op":')) {
        const request = JSON.parse(stdin) as { op?: string; sessionIds?: string[] }
        if (request.op === 'session-states' && socketServer.listening) {
          return {
            success: true,
            exitCode: 0,
            timedOut: false,
            cancelled: false,
            stdout: Buffer.from(JSON.stringify({
              type: 'session-states',
              states: (request.sessionIds ?? []).map(sessionId => ({ sessionId, running: true })),
            }) + '\n', 'utf8'),
            stderr: '',
            durationMs: 1,
            truncated: false,
          }
        }
        return {
          success: false,
          exitCode: 42,
          timedOut: false,
          cancelled: false,
          stdout: Buffer.alloc(0),
          stderr: 'DSH_SSH_HOST_TURN_UNAVAILABLE:ENOENT:no socket',
          durationMs: 3,
          truncated: false,
        }
      }
      if (opts?.stdin === undefined) {
        return {
          success: true,
          exitCode: 0,
          timedOut: false,
          cancelled: false,
          stdout: Buffer.from(JSON.stringify({ ok: true, sessions: [], signalled: [] }) + '\n', 'utf8'),
          stderr: '',
          durationMs: 1,
          truncated: false,
        }
      }
      throw new Error('unexpected remote command')
    })
    const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
    store.patchDevice({ alias: 'lab1', enabled: true, dshHome: remoteDsh })
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, {
      store,
      watchActiveIntervalMs: 30,
      watchIdleIntervalMs: 30,
    })
    const received: RemoteProjectsServerFrame[] = []
    let notify: (() => void) | undefined
    const waitForFrame = async (predicate: () => boolean): Promise<void> => {
      while (!predicate()) {
        await new Promise<void>(resolve => { notify = resolve })
      }
    }
    try {
      const synced = await manager.syncDevice('lab1')
      expect(synced.hostTurnAvailable).toBe(true)
      expect(synced.projects[0]?.sessions.find(session => session.id === sessionId)?.running).toBe(true)
      await manager.startWatch('w-orphan', { alias: 'lab1', sessionId, limit: 20 }, (frame) => {
        received.push(frame)
        const fn = notify
        notify = undefined
        fn?.()
      })
      const initial = received.find(frame => frame.type === 'snapshot')
      expect(initial?.type === 'snapshot' && initial.page.running).toBe(true)

      // When the remote host disappears and a cancel confirms the host bridge is gone
      await new Promise<void>(resolve => socketServer.close(() => resolve()))
      await expect(manager.cancelRemoteSession('lab1', sessionId)).rejects.toThrow('remote DSH host is not running')

      // Then the unchanged open turn is reported idle to the watcher, page reads, and device summary
      await waitForFrame(() => received.some(frame => frame.type === 'delta' && frame.running === false))
      const idleDelta = received.find(frame => frame.type === 'delta' && frame.running === false)
      expect(idleDelta?.type === 'delta' && idleDelta.items).toEqual([])
      const page = await manager.readSession({ alias: 'lab1', sessionId, limit: 20 })
      expect(page.running).toBe(false)
      const refreshed = await manager.syncDevice('lab1')
      expect(refreshed.hostTurnAvailable).toBe(false)
      expect(refreshed.projects[0]?.sessions.find(session => session.id === sessionId)?.running).toBe(false)
    } finally {
      manager.dispose()
      if (socketServer.listening) {
        await new Promise<void>(resolve => socketServer.close(() => resolve()))
      }
    }
  })

  it.runIf(process.platform !== 'win32')('operator reusing an unchanged index still clears cached spinners when the live host reports stopped sessions', async () => {
    // Given a cached open turn whose remote index fingerprint no longer changes
    const remoteDsh = makeTempDir('dsh-rp-live-state-remote-')
    const localState = makeTempDir('dsh-rp-live-state-local-')
    const { sessionId } = seedFakeRemoteDshHome(remoteDsh)
    seedOpenRemoteTurn(remoteDsh, sessionId)
    let hostRunning = true
    let stateQueries = 0
    const socketPath = join(remoteDsh, 'dsh-ssh-host-turn.sock')
    const socketServer = createServer((socket) => {
      socket.setEncoding('utf8')
      let buffer = ''
      socket.on('data', (chunk: string) => {
        buffer += chunk
        if (!buffer.includes('\n')) return
        try {
          const request = JSON.parse(buffer.split('\n')[0]!) as { op?: string }
          if (request.op === 'hello') socket.end(JSON.stringify({ type: 'ready', pid: 1 }) + '\n')
          else if (request.op === 'list-presets') socket.end(JSON.stringify({ type: 'presets', presets: [] }) + '\n')
          else socket.destroy()
        } catch { socket.destroy() }
      })
    })
    await new Promise<void>(resolve => socketServer.listen(socketPath, resolve))
    const engine = new FakeSshEngine([hostSummary('lab1')], async (_alias, _command, opts) => {
      const stdin = String(opts?.stdin ?? '')
      if (stdin.startsWith('const __INPUT__')) return runLocalNodeScript(stdin)
      if (stdin.startsWith('{"op":')) {
        const request = JSON.parse(stdin) as { op?: string; sessionIds?: string[] }
        if (request.op === 'session-states') {
          stateQueries += 1
          return {
            success: true,
            exitCode: 0,
            timedOut: false,
            cancelled: false,
            stdout: Buffer.from(JSON.stringify({
              type: 'session-states',
              states: (request.sessionIds ?? []).map(id => ({ sessionId: id, running: hostRunning })),
            }) + '\n', 'utf8'),
            stderr: '',
            durationMs: 1,
            truncated: false,
          }
        }
      }
      if (opts?.stdin === undefined) {
        return {
          success: true,
          exitCode: 0,
          timedOut: false,
          cancelled: false,
          stdout: Buffer.from(JSON.stringify({ ok: true, sessions: [] }) + '\n', 'utf8'),
          stderr: '',
          durationMs: 1,
          truncated: false,
        }
      }
      throw new Error('unexpected remote command')
    })
    const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
    store.patchDevice({ alias: 'lab1', enabled: true, dshHome: remoteDsh })
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
    try {
      const running = await manager.syncDevice('lab1')
      expect(running.projects[0]?.sessions.find(session => session.id === sessionId)?.running).toBe(true)

      // When the host settles the turn without another session-file or projection-cache change
      hostRunning = false
      const stopped = await manager.syncDevice('lab1')

      // Then the unchanged index cannot keep the cached summary spinning
      expect(stopped.projects[0]?.sessions.find(session => session.id === sessionId)?.running).toBe(false)
      expect(stateQueries).toBe(2)
    } finally {
      manager.dispose()
      await new Promise<void>(resolve => socketServer.close(() => resolve()))
    }
  })

  it('operator streaming a fallback turn on a dead-host device keeps it running until cancelled, then it settles idle', async () => {
    // Given a dead-host device with an orphaned open turn in its session log
    const remoteDsh = makeTempDir('dsh-rp-localturn-remote-')
    const localState = makeTempDir('dsh-rp-localturn-local-')
    const { sessionId } = seedFakeRemoteDshHome(remoteDsh)
    seedOpenRemoteTurn(remoteDsh, sessionId)
    const engine = new FakeSshEngine([hostSummary('lab1')], async (_alias, _command, opts) => {
      const stdin = String(opts?.stdin ?? '')
      if (stdin.startsWith('const __INPUT__')) return runLocalNodeScript(stdin)
      if (stdin.startsWith('{"op":')) {
        return {
          success: false,
          exitCode: 42,
          timedOut: false,
          cancelled: false,
          stdout: Buffer.alloc(0),
          stderr: 'DSH_SSH_HOST_TURN_UNAVAILABLE:ENOENT',
          durationMs: 2,
          truncated: false,
        }
      }
      if (opts?.stdin === undefined) {
        return {
          success: true,
          exitCode: 0,
          timedOut: false,
          cancelled: false,
          stdout: Buffer.from(JSON.stringify({ ok: true, sessions: [], signalled: [] }) + '\n', 'utf8'),
          stderr: '',
          durationMs: 1,
          truncated: false,
        }
      }
      opts?.onStdout?.(Buffer.from(JSON.stringify({ type: 'session', sessionId }) + '\n', 'utf8'))
      return new Promise<StreamExecResult>((resolve) => {
        opts?.signal?.addEventListener('abort', () => {
          resolve({
            success: false,
            exitCode: null,
            timedOut: false,
            cancelled: true,
            stdout: Buffer.alloc(0),
            stderr: '',
            durationMs: 5,
            truncated: false,
            error: 'command cancelled by the caller',
          })
        }, { once: true })
      })
    })
    const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
    store.patchDevice({ alias: 'lab1', enabled: true, dshHome: remoteDsh })
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
    try {
      const synced = await manager.syncDevice('lab1')
      expect(synced.hostTurnAvailable).toBe(false)
      expect(synced.projects[0]?.sessions.find(session => session.id === sessionId)?.running).toBe(false)

      // When a local fallback turn streams for that session while the host bridge stays unavailable
      let runId = ''
      const frames: RemoteProjectsServerFrame[] = []
      const turn = manager.runRemoteTurn(
        { requestId: 'req-local-1', alias: 'lab1', cwd: '/srv/demo-app', sessionId, prompt: 'keep going' },
        (frame) => {
          frames.push(frame)
          if (frame.type === 'turn_started') runId = frame.runId
        },
      )

      // Then the active local turn keeps the watched session running despite the dead host bridge
      const activePage = await manager.readSession({ alias: 'lab1', sessionId, limit: 20 })
      expect(activePage.running).toBe(true)

      // When the turn is cancelled
      expect(manager.cancelTurn(runId)).toBe(true)
      await turn

      // Then the aborted fallback turn leaves the orphaned log turn reported idle
      expect(frames.some(frame => frame.type === 'turn_done' && frame.cancelled === true)).toBe(true)
      const idlePage = await manager.readSession({ alias: 'lab1', sessionId, limit: 20 })
      expect(idlePage.running).toBe(false)
    } finally {
      manager.dispose()
    }
  })

  it('operator aborting one coalesced session read does not fail a sibling caller, and invalidateAlias resets volatile state while keeping config', async () => {
    // Given two concurrent callers reading the same remote session while caller A aborts
    const remoteDsh = makeTempDir('dsh-rp-iso-remote-')
    const localState = makeTempDir('dsh-rp-iso-local-')
    const { sessionId } = seedFakeRemoteDshHome(remoteDsh)
    const hosts = [hostSummary('lab2')]
    let releaseRead: (() => void) | undefined
    let execCount = 0
    const engine = new FakeSshEngine(hosts, async (_alias, _cmd, opts) => {
      execCount += 1
      await new Promise<void>(resolve => { releaseRead = resolve })
      return runLocalNodeScript(opts?.stdin ?? '')
    })
    const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
    store.patchDevice({ alias: 'lab2', enabled: true, dshHome: remoteDsh, pinnedProjects: [{ path: '/srv/pinned' }] })
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, {
      store,
      maxRawSessionBytes: 64,
    })

    // When caller A aborts while caller B awaits the shared remote-projected read (whose file exceeds maxRawSessionBytes)
    const abortA = new AbortController()
    const readA = manager.readSession({ alias: 'lab2', sessionId, signal: abortA.signal })
    const readB = manager.readSession({ alias: 'lab2', sessionId })
    abortA.abort()
    releaseRead?.()

    await expect(readA).rejects.toThrow('operation aborted')
    const pageB = await readB
    manager.invalidateAlias('lab2')
    const afterInvalidate = manager.getConfig().devices.find(d => d.alias === 'lab2')

    // Then caller B succeeds with remote projection (not blocked by 64B raw cap) and invalidateAlias retains saved config
    expect(execCount).toBe(1)
    expect(pageB.transport.mode).toBe('remote-projected')
    expect(pageB.items.length).toBe(4)
    expect(afterInvalidate?.enabled).toBe(true)
    expect(afterInvalidate?.pinnedProjects).toEqual([{ path: '/srv/pinned' }])

    // And watching a missing session emits error status and stops without lingering watch entry
    const missingFrames: RemoteProjectsServerFrame[] = []
    const fastEngine = new FakeSshEngine(hosts, async (_alias, _cmd, opts) => runLocalNodeScript(opts?.stdin ?? ''))
    const manager2 = new RemoteProjectsManager(fastEngine as unknown as SshEngine, { store, watchIdleIntervalMs: 20 })
    await manager2.startWatch('missing-1', { alias: 'lab2', sessionId: 'no-such-session' }, f => { missingFrames.push(f) })
    expect(missingFrames.some(f => f.type === 'status' && f.state === 'error')).toBe(true)
    manager2.dispose()
    manager.dispose()
  })

  it('operator syncing a remote device discovers non-secret model catalog and lists bounded project files for @ autocomplete', async () => {
    // Given a remote DSH home with cordis.patch.yml containing models + secrets, and a project tree with ignored dirs
    const remoteDsh = makeTempDir('dsh-rp-models-remote-')
    const localState = makeTempDir('dsh-rp-models-local-')
    const projectDir = makeTempDir('dsh-rp-files-proj-')
    seedFakeRemoteDshHome(remoteDsh)
    const webProfileDir = join(remoteDsh, 'profiles', 'web')
    mkdirSync(webProfileDir, { recursive: true })
    writeFileSync(
      join(webProfileDir, 'cordis.patch.yml'),
      [
        '- id: agent-default-model',
        '  config:',
        '    provider: deepseek-account',
        '    model: deepseek-flash',
        '    reasoningEffort: max',
        '- id: llm-custom',
        '  config:',
        '    providers:',
        '      deepseek-account:',
        '        displayName: DeepSeek Account',
        '        apiKey: sk-super-secret-value-do-not-leak',
        '        token: ghp_secret_token_never_expose',
        '        models:',
        '          - id: deepseek-flash',
        '            name: DeepSeek Flash',
        '            contextWindow: 131072',
        '            reasoningEfforts:',
        '              - low',
        '              - medium',
        '              - high',
        '              - max',
        '          - id: deepseek-pro',
        '            name: DeepSeek Pro',
        '            contextWindow: 262144',
        '            reasoningEfforts:',
        '              low:',
        '                budgetTokens: 1024',
        '              High:',
        '                budgetTokens: 4096',
      ].join('\n') + '\n',
      'utf8',
    )
    mkdirSync(join(projectDir, 'src', 'utils'), { recursive: true })
    mkdirSync(join(projectDir, 'packages', 'core', 'src'), { recursive: true })
    mkdirSync(join(projectDir, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(projectDir, '.git'), { recursive: true })
    for (let i = 0; i < 95; i += 1) {
      writeFileSync(join(projectDir, `root_${String(i).padStart(2, '0')}.txt`), 'x\n', 'utf8')
    }
    writeFileSync(join(projectDir, 'src', 'app.ts'), 'export const app = 1\n', 'utf8')
    writeFileSync(join(projectDir, 'src', 'utils', 'format.ts'), 'export const fmt = 1\n', 'utf8')
    writeFileSync(join(projectDir, 'packages', 'core', 'src', 'needle_target.ts'), 'export const target = 1\n', 'utf8')
    writeFileSync(join(projectDir, 'README.md'), '# Demo\n', 'utf8')
    writeFileSync(join(projectDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n', 'utf8')
    writeFileSync(join(projectDir, '.git', 'config'), '[core]\n', 'utf8')

    const hosts = [hostSummary('lab-models')]
    let execCalls = 0
    const engine = new FakeSshEngine(hosts, async (_alias, _cmd, opts) => {
      execCalls += 1
      return runLocalNodeScript(opts?.stdin ?? '')
    })
    const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
    store.patchDevice({ alias: 'lab-models', enabled: true, dshHome: remoteDsh })
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })

    // When syncing the device and searching project files twice for the same query
    const snap = await manager.syncDevice('lab-models', { force: true })
    const callsAfterSync = execCalls
    const files1 = await manager.listProjectFiles({ alias: 'lab-models', cwd: projectDir, query: 'app', limit: 20 })
    const files2 = await manager.listProjectFiles({ alias: 'lab-models', cwd: projectDir, query: 'app', limit: 20 })
    const deepNeedle = await manager.listProjectFiles({ alias: 'lab-models', cwd: projectDir, query: 'needle_target', limit: 20 })
    const allFiles = await manager.listProjectFiles({ alias: 'lab-models', cwd: projectDir, query: '', limit: 20 })

    // Then non-secret model catalog & defaultModel are discovered, secrets never appear, and ignored dirs stay hidden
    expect(snap.defaultModel).toEqual({
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      reasoningEffort: 'max',
    })
    expect(snap.models?.some(m => m.id === 'deepseek-flash' && m.contextWindow === 131072 && m.reasoningEfforts?.includes('max'))).toBe(true)
    const proModel = snap.models?.find(m => m.id === 'deepseek-pro')
    expect(proModel?.contextWindow).toBe(262144)
    expect(proModel?.reasoningEfforts).toEqual(['low', 'high'])
    const serialized = JSON.stringify(snap)
    expect(serialized).not.toContain('sk-super-secret-value-do-not-leak')
    expect(serialized).not.toContain('ghp_secret_token_never_expose')
    expect(files1.some(f => f.path === 'src/app.ts' && f.kind === 'file')).toBe(true)
    expect(deepNeedle.some(f => f.path === 'packages/core/src/needle_target.ts' && f.kind === 'file')).toBe(true)
    expect(files2).toEqual(files1)
    expect(execCalls).toBe(callsAfterSync + 1)
    expect(allFiles.some(f => f.path.includes('node_modules') || f.path.includes('.git'))).toBe(false)
    manager.dispose()
  })

  it('operator loading remote attachment, inline, and path images gets LRU-cached verified raster bytes while invalid or non-raster targets fail', async () => {
    // Given a remote DSH home with a v1 attachment object, an inline PNG session, a project PNG, and a disguised SVG file
    const remoteDsh = makeTempDir('dsh-rp-img-remote-')
    const localState = makeTempDir('dsh-rp-img-local-')
    const projectDir = makeTempDir('dsh-rp-img-proj-')
    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4YWODFTEMLQkAZZlQAVIPr1MAAAAASUVORK5CYII=', 'base64')
    const attHex = '850a58d24cb1f8e691425ba9e5190bd6f51c1003fc4d41ee064fa3407d78dacf'
    const attDir = join(remoteDsh, 'attachments', 'v1', 'objects', attHex.slice(0, 2))
    mkdirSync(attDir, { recursive: true })
    writeFileSync(join(attDir, attHex), pngBytes)

    const sessionId = 'sess-inline-img'
    const sessionDir = join(remoteDsh, 'sessions', '--proj--', sessionId)
    mkdirSync(sessionDir, { recursive: true })
    const events = [
      JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1797000000000, cwd: projectDir }),
      JSON.stringify({
        type: 'user/message',
        seq: 1,
        time: 1797000001000,
        data: {
          content: [{ type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4YWODFTEMLQkAZZlQAVIPr1MAAAAASUVORK5CYII=' }],
        },
      }),
    ].join('\n')
    writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(events, 'utf8')))

    mkdirSync(join(projectDir, 'shots'), { recursive: true })
    writeFileSync(join(projectDir, 'shots', 'ui.png'), pngBytes)
    writeFileSync(join(projectDir, 'shots', 'evil.png'), '<svg onload="alert(1)"></svg>', 'utf8')

    let execCount = 0
    const engine = new FakeSshEngine([hostSummary('lab-img')], async (_alias, _cmd, opts) => {
      execCount += 1
      return runLocalNodeScript(opts?.stdin ?? '')
    })
    const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
    store.patchDevice({ alias: 'lab-img', enabled: true, dshHome: remoteDsh })
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })

    // When fetching attachment twice (verifying LRU cache), inline image, path image, and rejecting unsafe inputs
    const att1 = await manager.readSessionImage({ alias: 'lab-img', source: 'attachment', attachmentId: `sha256:${attHex}` })
    const att2 = await manager.readSessionImage({ alias: 'lab-img', source: 'attachment', attachmentId: `sha256:${attHex}` })
    const execAfterAtt = execCount
    const inlineImg = await manager.readSessionImage({ alias: 'lab-img', source: 'inline', sessionId, seq: 1, partIndex: 0 })
    const pathImg = await manager.readSessionImage({ alias: 'lab-img', source: 'path', path: 'shots/ui.png', cwd: projectDir })

    // Then verified PNG bytes return cleanly, attachment hit LRU cache, and unsafe/non-raster targets reject
    expect(att1.mediaType).toBe('image/png')
    expect(att1.immutable).toBe(true)
    expect(att1.data.equals(pngBytes)).toBe(true)
    expect(att2.data.equals(pngBytes)).toBe(true)
    expect(execAfterAtt).toBe(1)
    expect(inlineImg.mediaType).toBe('image/png')
    expect(inlineImg.data.equals(pngBytes)).toBe(true)
    expect(pathImg.mediaType).toBe('image/png')
    expect(pathImg.data.equals(pngBytes)).toBe(true)
    await expect(
      manager.readSessionImage({ alias: 'lab-img', source: 'attachment', attachmentId: '../etc/passwd' }),
    ).rejects.toThrow(/invalid attachmentId/i)
    await expect(
      manager.readSessionImage({ alias: 'lab-img', source: 'path', path: '/etc/passwd' }),
    ).rejects.toThrow(/unsupported image extension/i)
    await expect(
      manager.readSessionImage({ alias: 'lab-img', source: 'path', path: 'shots/evil.png', cwd: projectDir }),
    ).rejects.toThrow(/non-raster/i)
    manager.dispose()
  })

  it('operator syncing a remote host excludes subagent and side sessions from projects and ungrouped rows', async () => {
    // Given a remote DSH home with one ordinary session plus subagent and side children sharing the project cwd
    const localState = makeTempDir('dsh-rp-filter-local-')
    const remoteDsh = makeTempDir('dsh-rp-filter-remote-')
    const { sessionId, projectPath } = seedFakeRemoteDshHome(remoteDsh)
    const projCacheDir = join(remoteDsh, 'storages', 'session_projcache', 'sessions')
    const sessionsDir = join(remoteDsh, 'sessions', '--srv-demo-app--')
    const subagentId = '4083862a-c427-4965-9e4f-9a9dbc7f683f'
    const sideId = 'session-side-child-001'
    for (const [id, origin] of [[subagentId, 'subagent'], [sideId, 'side']] as const) {
      const dir = join(sessionsDir, id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'session.v4.jsonl.zstd'),
        zstdCompressSync(Buffer.from(JSON.stringify({
          type: 'session',
          version: 4,
          id,
          createdAt: 1797000006000,
          cwd: projectPath,
          parentSession: sessionId,
          origin,
        }) + '\n', 'utf8')),
      )
    }
    writeFileSync(
      join(projCacheDir, `${subagentId}.json`),
      JSON.stringify({
        version: 7,
        record: {
          identity: { formatVersion: 4, createdAt: 1797000006000, cwd: projectPath },
          rows: {
            title: { ver: 1, seq: 1, val: null },
            sessionListMetadata: { ver: 1, seq: 1, val: { blank: false, lastPromptAt: null } },
            subagent: { ver: 2, seq: 1, val: { identity: { mode: 'continuable', label: 'child', seq: 0 } } },
          },
        },
      }),
    )
    writeFileSync(
      join(projCacheDir, `${sideId}.json`),
      JSON.stringify({
        version: 7,
        record: {
          identity: { formatVersion: 4, createdAt: 1797000006000, cwd: projectPath },
          rows: {
            title: { ver: 1, seq: 1, val: 'Side thread' },
            sessionListMetadata: { ver: 1, seq: 1, val: { blank: false, lastPromptAt: 1797000006000 } },
          },
        },
      }),
    )

    const engine = new FakeSshEngine([hostSummary('mac')], async (_alias, _cmd, opts) => {
      return runLocalNodeScript(opts?.stdin ?? '')
    })
    const { manager } = setupManager(engine, localState, 'mac', remoteDsh)

    // When syncing the device
    const snapshot = await manager.syncDevice('mac')

    // Then only the ordinary session is listed; subagent and side children never become sidebar rows
    expect(snapshot.projects[0]?.sessions.map(session => session.id)).toEqual([sessionId])
    expect(snapshot.ungroupedSessions.map(session => session.id)).not.toContain(subagentId)
    expect(snapshot.ungroupedSessions.map(session => session.id)).not.toContain(sideId)
    manager.dispose()
  })

  it('operator listing remote project skills validates probe output and rejects unknown hosts', async () => {
    // Given a fake SSH stream returning valid and malformed skill records
    const localState = makeTempDir('dsh-rp-skills-local-')
    const engine = new FakeSshEngine([hostSummary('lab-skills')], async (_alias, _command, opts) => {
      const input = JSON.parse(String(opts?.stdin ?? '').split('\n')[0]!.slice('const __INPUT__ = '.length).replace(/;$/, '')) as {
        cwd: string
        dshHome?: string
      }
      expect(input.cwd).toBe('/srv/skills-app')
      expect(input.dshHome).toBe('/srv/dsh-home')
      return {
        success: true,
        exitCode: 0,
        timedOut: false,
        cancelled: false,
        stdout: Buffer.from(`${ENVELOPE_PREFIX}raw:${JSON.stringify({
          ok: true,
          skills: [
            { name: 'deploy', description: '  Deploy the service  ', userInvocable: true, modelInvocable: true },
            { name: 'Bad Name', description: 'invalid name', userInvocable: true, modelInvocable: true },
            { name: 'blank-desc', description: '   ', userInvocable: true, modelInvocable: true },
            { name: 'user-only', description: 'Only user', userInvocable: false, modelInvocable: false },
          ],
        })}\n`, 'utf8'),
        stderr: '',
        durationMs: 1,
        truncated: false,
      }
    })
    const { manager } = setupManager(engine, localState, 'lab-skills', '/srv/dsh-home')

    // When listing skills for a remote project
    const skills = await manager.listProjectSkills({ alias: 'lab-skills', cwd: '/srv/skills-app' })

    // Then malformed records are dropped and valid records keep their normalized copy and flags
    expect(skills).toEqual([
      { name: 'deploy', description: 'Deploy the service', userInvocable: true, modelInvocable: true },
      { name: 'user-only', description: 'Only user', userInvocable: false, modelInvocable: false },
    ])
    await expect(manager.listProjectSkills({ alias: 'missing', cwd: '/srv/skills-app' })).rejects.toThrow(/unknown ssh host/i)
    manager.dispose()
  })

  it('operator sending a remote prompt with a staged image forwards the manifest on stdin, rejects bad uploads, and consumes the image once', async () => {
    // Given a manager with a fake SSH engine capturing the image turn command and stdin
    const localState = makeTempDir('dsh-rp-img-local-')
    const remoteDsh = makeTempDir('dsh-rp-img-remote-')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4YWODFTEMLQkAZZlQAVIPr1MAAAAASUVORK5CYII=', 'base64')
    let remoteAccepts = true
    const captured: Array<{ command: string; stdin: string | Buffer | undefined }> = []
    const engine = new FakeSshEngine([hostSummary('lab-img')], async (_alias, command, opts) => {
      captured.push({ command, stdin: opts?.stdin })
      if (opts?.stdin !== undefined) {
        const stdout = Buffer.from([
          JSON.stringify({ type: 'session', sessionId: 'session-img-out', cwd: '/srv/img-app' }),
          ...(remoteAccepts ? [JSON.stringify({ type: 'prompt_accepted', sessionId: 'session-img-out' })] : []),
          JSON.stringify(remoteAccepts
            ? { type: 'final', sessionId: 'session-img-out', reason: 'completed', text: 'ok' }
            : { type: 'error', message: 'remote image admission failed' }),
        ].join('\n') + '\n', 'utf8')
        opts.onStdout?.(stdout)
        return {
          success: true,
          exitCode: 0,
          timedOut: false,
          cancelled: false,
          stdout,
          stderr: '',
          durationMs: 1,
          truncated: false,
        }
      }
      return {
        success: true,
        exitCode: 0,
        timedOut: false,
        cancelled: false,
        stdout: Buffer.alloc(0),
        stderr: '',
        durationMs: 1,
        truncated: false,
      }
    })
    const { manager } = setupManager(engine, localState, 'lab-img', remoteDsh)

    // When staging a valid PNG, rejecting malformed uploads, and running an image-only remote turn
    const receipt = manager.storePromptImage({ mediaType: 'image/png', data: png, name: 'shot.png' })
    expect(receipt.mediaType).toBe('image/png')
    expect(receipt.bytes).toBe(png.length)
    expect(receipt.attachmentId).toBe(`sha256:${createHash('sha256').update(png).digest('hex')}`)
    expect(() => manager.storePromptImage({ mediaType: 'image/jpeg', data: png })).toThrow(/do not match/i)
    expect(() => manager.storePromptImage({ mediaType: 'image/png', data: Buffer.alloc(0) })).toThrow(/empty/i)
    const frames: RemoteProjectsServerFrame[] = []
    await manager.runRemoteTurn(
      {
        requestId: 'req-img-1',
        alias: 'lab-img',
        cwd: '/srv/img-app',
        sessionId: 'session-img-out',
        prompt: '',
        images: [receipt.id],
        permissionMode: 'workspace-write',
      },
      frame => frames.push(frame),
    )
    const payload = JSON.parse(String(captured[0]?.stdin)) as {
      prompt: string
      images: Array<{ type: string; mediaType: string; data: string; name?: string }>
      config: { cwd: string; permissionMode: string }
    }
    const framesAfterSecond: RemoteProjectsServerFrame[] = []
    await manager.runRemoteTurn(
      {
        requestId: 'req-img-2',
        alias: 'lab-img',
        cwd: '/srv/img-app',
        prompt: '',
        images: [receipt.id],
      },
      frame => framesAfterSecond.push(frame),
    )

    // Then the launcher receives the image blocks and permission config, the turn completes, and consumed ids cannot be replayed
    expect(captured[0]?.command).toContain('node -e')
    expect(payload.prompt).toBe('')
    expect(payload.images).toEqual([{
      type: 'image',
      mediaType: 'image/png',
      data: png.toString('base64'),
      name: 'shot.png',
    }])
    expect(payload.config).toMatchObject({ cwd: '/srv/img-app', permissionMode: 'workspace-write', dshHome: remoteDsh })
    expect(frames.some(frame => frame.type === 'turn_done' && frame.ok)).toBe(true)
    expect(framesAfterSecond.some(frame => frame.type === 'error' && frame.requestId === 'req-img-2')).toBe(true)

    // When a mirror waits for actual remote acceptance and the first attempt is refused before acceptance
    const deferred = manager.storePromptImage({ mediaType: 'image/png', data: png, name: 'deferred.png' })
    remoteAccepts = false
    const refusedFrames: RemoteProjectsServerFrame[] = []
    await manager.runRemoteTurn({
      requestId: 'req-img-deferred-refused',
      alias: 'lab-img',
      cwd: '/srv/img-app',
      sessionId: 'session-img-out',
      prompt: '',
      images: [deferred.id],
      awaitRemoteAccept: true,
    }, frame => refusedFrames.push(frame))
    remoteAccepts = true
    const acceptedFrames: RemoteProjectsServerFrame[] = []
    await manager.runRemoteTurn({
      requestId: 'req-img-deferred-accepted',
      alias: 'lab-img',
      cwd: '/srv/img-app',
      sessionId: 'session-img-out',
      prompt: '',
      images: [deferred.id],
      awaitRemoteAccept: true,
    }, frame => acceptedFrames.push(frame))

    // Then refusal emits no premature start and the same receipt remains available for the accepted retry
    expect(refusedFrames.some(frame => frame.type === 'turn_started')).toBe(false)
    expect(refusedFrames.some(frame => frame.type === 'turn_done' && !frame.ok)).toBe(true)
    expect(acceptedFrames.filter(frame => frame.type === 'turn_started')).toHaveLength(1)
    expect(acceptedFrames.some(frame => frame.type === 'turn_done' && frame.ok)).toBe(true)
    const discarded = manager.storePromptImage({ mediaType: 'image/png', data: png })
    expect(manager.discardPromptImage(discarded.id)).toBe(true)
    expect(manager.discardPromptImage(discarded.id)).toBe(false)
    const discardedFrames: RemoteProjectsServerFrame[] = []
    await manager.runRemoteTurn({
      requestId: 'req-img-discarded',
      alias: 'lab-img',
      cwd: '/srv/img-app',
      prompt: '',
      images: [discarded.id],
    }, frame => discardedFrames.push(frame))
    expect(discardedFrames.some(frame => frame.type === 'error' && /expired or unknown/.test(frame.error ?? ''))).toBe(true)
    manager.dispose()
  })

  it('operator cancelling before remote acceptance keeps the receipt when a late admission arrives', async () => {
    // Given a headless turn whose acceptance can be emitted after local cancellation
    const localState = makeTempDir('dsh-rp-late-local-')
    const remoteDsh = makeTempDir('dsh-rp-late-remote-')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4YWODFTEMLQkAZZlQAVIPr1MAAAAASUVORK5CYII=', 'base64')
    let emit: ((chunk: Buffer) => void) | undefined
    const engine = new FakeSshEngine([hostSummary('lab-late')], async (_alias, _command, opts) => {
      emit = opts?.onStdout
      return {
        success: false,
        exitCode: 1,
        timedOut: false,
        cancelled: true,
        stdout: Buffer.alloc(0),
        stderr: '',
        durationMs: 1,
        truncated: false,
      }
    })
    const { manager } = setupManager(engine, localState, 'lab-late', remoteDsh)
    const receipt = manager.storePromptImage({ mediaType: 'image/png', data: png })
    let runId = ''
    const frames: RemoteProjectsServerFrame[] = []
    const running = manager.runRemoteTurn({
      requestId: 'req-late-accept',
      alias: 'lab-late',
      cwd: '/srv/img-app',
      sessionId: 'session-img-out',
      prompt: '',
      images: [receipt.id],
      awaitRemoteAccept: true,
      onRunId: id => { runId = id },
    }, frame => frames.push(frame))
    // When the attempt is cancelled before a stale prompt_accepted arrives
    expect(runId).not.toBe('')
    expect(manager.cancelTurn(runId)).toBe(true)
    emit?.(Buffer.from(JSON.stringify({ type: 'prompt_accepted', sessionId: 'session-img-out' }) + '\n', 'utf8'))
    await running
    // Then no start is emitted and the cancelled attempt cannot consume the staged image
    expect(frames.some(frame => frame.type === 'turn_started')).toBe(false)
    const pending = (manager as unknown as { pendingPromptImages: Map<string, unknown> }).pendingPromptImages
    expect(pending.has(receipt.id)).toBe(true)
    manager.dispose()
  })

  it('operator forcing a sync while a non-forced probe is in flight gets a fresh probe after it settles', async () => {
    // Given an enabled host whose first probe stays open behind a gate
    const localState = makeTempDir('dsh-rp-force-')
    const remoteDsh = makeTempDir('dsh-rp-force-remote-')
    seedFakeRemoteDshHome(remoteDsh)
    let releaseFirst!: () => void
    const gate = new Promise<void>(resolve => { releaseFirst = resolve })
    let probes = 0
    const engine = new FakeSshEngine([hostSummary('mac')], async (_alias, _cmd, opts) => {
      probes += 1
      if (probes === 1) await gate
      return runLocalNodeScript(opts?.stdin ?? '')
    })
    const { manager } = setupManager(engine, localState, 'mac', remoteDsh)

    // When a forced sync arrives while the non-forced probe is still in flight
    const first = manager.syncDevice('mac')
    const forced = manager.syncDevice('mac', { force: true })
    releaseFirst()
    const [initial, refreshed] = await Promise.all([first, forced])

    // Then the forced call waits for the in-flight probe and runs its own fresh probe
    expect(probes).toBe(2)
    expect(initial.status).toBe('online')
    expect(refreshed.status).toBe('online')
    expect(refreshed.fingerprint).toBe(initial.fingerprint)
    manager.dispose()
  })
})

function runLocalShell(command: string): Promise<StreamExecResult> {
  const started = Date.now()
  const result = runPosixSh(command)
  return Promise.resolve({
    success: result.status === 0,
    exitCode: result.status,
    timedOut: false,
    cancelled: false,
    stdout: result.stdout,
    stderr: result.stderr.toString('utf8'),
    durationMs: Date.now() - started,
    truncated: false,
  })
}

describe('remote fallback turn lifecycle resilience', () => {
  it('operator discovering live detached runs across manager restarts reports running until the remote runner finishes', async () => {
    // Given an open session log and a live detached runner status file on a device without a host bridge
    const remoteDsh = makeTempDir('dsh-rp-det-remote-')
    const localState = makeTempDir('dsh-rp-det-local-')
    const { sessionId } = seedFakeRemoteDshHome(remoteDsh)
    seedOpenRemoteTurn(remoteDsh, sessionId)
    let clock = 1_000_000
    const runDir = join(remoteDsh, 'dsh-ssh-turns', 'run-det-live-1')
    mkdirSync(runDir, { recursive: true })
    const statusPath = join(runDir, 'status.json')
    writeFileSync(statusPath, JSON.stringify({ pid: process.pid, runId: 'run-det-live-1', sessionId, startedAt: clock, done: false }))

    const engine = new FakeSshEngine([hostSummary('lab-det')], async (_alias, command, opts) => {
      if (opts?.stdin === undefined) return runLocalShell(command)
      const stdin = String(opts.stdin)
      if (stdin.startsWith('const __INPUT__')) return runLocalNodeScript(stdin)
      if (stdin.startsWith('{"op":')) {
        return {
          success: false,
          exitCode: 42,
          timedOut: false,
          cancelled: false,
          stdout: Buffer.alloc(0),
          stderr: 'DSH_SSH_HOST_TURN_UNAVAILABLE:ENOENT:no socket',
          durationMs: 2,
          truncated: false,
        }
      }
      throw new Error('unexpected remote command')
    })

    const { manager: firstManager } = setupManager(engine, localState, 'lab-det', remoteDsh, { now: () => clock })
    let secondManager: RemoteProjectsManager | undefined
    try {
      const firstSync = await firstManager.syncDevice('lab-det')
      expect(firstSync.hostTurnAvailable).toBe(false)
      expect(firstSync.projects.flatMap(p => p.sessions).find(s => s.id === sessionId)?.running).toBe(true)
      firstManager.dispose()

      // When a fresh manager instance (simulating a local host restart) inspects the same session
      secondManager = new RemoteProjectsManager(engine as unknown as SshEngine, {
        store: new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json')),
        now: () => clock,
      })
      secondManager.patchDeviceConfig({ alias: 'lab-det', enabled: true, dshHome: remoteDsh })
      const pageWhileLive = await secondManager.readSession({ alias: 'lab-det', sessionId, limit: 20 })

      // And the detached runner finishes on the remote host
      writeFileSync(statusPath, JSON.stringify({ pid: process.pid, runId: 'run-det-live-1', sessionId, startedAt: clock, done: true, exitCode: 0, finishedAt: clock + 10_000 }))
      clock += 10_000
      const pageAfterFinish = await secondManager.readSession({ alias: 'lab-det', sessionId, limit: 20 })

      // Then running reflects live detached execution before finish and settles idle after finish
      expect(pageWhileLive.running).toBe(true)
      expect(pageAfterFinish.running).toBe(false)
    } finally {
      firstManager.dispose()
      secondManager?.dispose()
    }
  })

  it('operator detaching local streams via stopAllStreams does not emit a cancelled turn_done', async () => {
    // Given a fallback turn whose follower stays open until aborted
    const remoteDsh = makeTempDir('dsh-rp-detach-stop-remote-')
    const localState = makeTempDir('dsh-rp-detach-stop-local-')
    seedFakeRemoteDshHome(remoteDsh)
    const engine = new FakeSshEngine([hostSummary('lab-stop')], async (_alias, _cmd, opts) => {
      const stdin = String(opts?.stdin ?? '')
      if (stdin.startsWith('{"prompt":')) {
        opts?.onStdout?.(Buffer.from(JSON.stringify({ type: 'session', sessionId: 'session-det-9' }) + '\n'))
        return new Promise<StreamExecResult>((resolve) => {
          opts?.signal?.addEventListener('abort', () => {
            resolve({
              success: false,
              exitCode: null,
              timedOut: false,
              cancelled: true,
              stdout: Buffer.alloc(0),
              stderr: '',
              durationMs: 2,
              truncated: false,
              error: 'command cancelled by the caller',
            })
          }, { once: true })
        })
      }
      throw new Error('unexpected auxiliary command')
    })
    const { manager } = setupManager(engine, localState, 'lab-stop', remoteDsh)
    const frames: RemoteProjectsServerFrame[] = []
    const turn = manager.runRemoteTurn(
      { requestId: 'req-detach-1', alias: 'lab-stop', cwd: '/srv/demo-app', prompt: 'keep going' },
      frame => frames.push(frame),
    )

    // When stopAllStreams detaches local followers without user cancellation
    while (!frames.some(f => f.type === 'turn_started')) await Promise.resolve()
    manager.stopAllStreams()
    await turn

    // Then no cancelled turn_done is emitted for the still-running remote turn
    expect(frames.some(f => f.type === 'turn_started')).toBe(true)
    expect(frames.some(f => f.type === 'turn_done')).toBe(false)
    manager.dispose()
  })
})

describe('detached liveness and cancel edge cases', () => {
  it('operator keeping running state when a detached liveness probe times out instead of reporting idle', async () => {
    // Given a session with an open turn on a bridge-less device and a controllable active-runs probe
    const remoteDsh = makeTempDir('dsh-rp-probe-timeout-remote-')
    const localState = makeTempDir('dsh-rp-probe-timeout-local-')
    const { sessionId } = seedFakeRemoteDshHome(remoteDsh)
    seedOpenRemoteTurn(remoteDsh, sessionId)
    let clock = 1_000_000
    let probeFails = false
    let activeSessions: Array<{ runId: string; sessionId: string }> = [{ runId: 'r1', sessionId }]
    const engine = new FakeSshEngine([hostSummary('lab-pto')], async (_alias, _command, opts) => {
      if (opts?.stdin === undefined) {
        if (probeFails) throw new Error('simulated probe timeout')
        return {
          success: true,
          exitCode: 0,
          timedOut: false,
          cancelled: false,
          stdout: Buffer.from(JSON.stringify({ ok: true, sessions: activeSessions }) + '\n', 'utf8'),
          stderr: '',
          durationMs: 1,
          truncated: false,
        }
      }
      const stdin = String(opts.stdin)
      if (stdin.startsWith('const __INPUT__')) return runLocalNodeScript(stdin)
      throw new Error('unexpected probe payload')
    })
    const { manager } = setupManager(engine, localState, 'lab-pto', remoteDsh, { now: () => clock })
    try {
      await manager.syncDevice('lab-pto')
      const livePage = await manager.readSession({ alias: 'lab-pto', sessionId, limit: 20 })
      expect(livePage.running).toBe(true)

      // When cache TTL expires and the next liveness probe fails on transport
      probeFails = true
      clock += 10_000
      const timeoutPage = await manager.readSession({ alias: 'lab-pto', sessionId, limit: 20 })

      // Then it conservatively keeps open-turn running instead of asserting idle on unknown probe state
      expect(timeoutPage.running).toBe(true)

      // When a subsequent probe succeeds and confirms no active runner
      probeFails = false
      activeSessions = []
      clock += 10_000
      const recoveredPage = await manager.readSession({ alias: 'lab-pto', sessionId, limit: 20 })
      expect(recoveredPage.running).toBe(false)
    } finally {
      manager.dispose()
    }
  })

  it('operator failing to confirm remote cancellation does not receive a false cancelled turn_done', async () => {
    // Given a running fallback turn whose control channel fails to execute the cancel command
    const localState = makeTempDir('dsh-rp-cancel-fail-local-')
    const engine = new FakeSshEngine([hostSummary('lab-cf')], async (_alias, _cmd, opts) => {
      if (opts?.stdin === undefined) throw new Error('simulated control ssh failure')

      opts?.onStdout?.(Buffer.from(JSON.stringify({ type: 'session', sessionId: 'session-cf-1' }) + '\n', 'utf8'))
      return new Promise<StreamExecResult>((resolve) => {
        opts?.signal?.addEventListener('abort', () => {
          resolve({
            success: false,
            exitCode: null,
            timedOut: false,
            cancelled: true,
            stdout: Buffer.alloc(0),
            stderr: '',
            durationMs: 2,
            truncated: false,
            error: 'command cancelled by the caller',
          })
        }, { once: true })
      })
    })
    const { manager } = setupManager(engine, localState, 'lab-cf', makeTempDir('dsh-rp-cf-home-'))
    const frames: RemoteProjectsServerFrame[] = []
    let runId = ''
    const turn = manager.runRemoteTurn(
      { requestId: 'req-cf-1', alias: 'lab-cf', cwd: '/srv/work', prompt: 'long job' },
      (frame) => {
        frames.push(frame)
        if (frame.type === 'turn_started') runId = frame.runId
      },
    )
    try {
      while (!frames.some(f => f.type === 'turn_started')) await Promise.resolve()

      // When the user cancels and remote control cancellation cannot be confirmed
      expect(manager.cancelTurn(runId)).toBe(true)
      await turn

      // Then turn_done reports an unconfirmed error instead of cancelled=true
      const done = frames.find(f => f.type === 'turn_done')
      expect(done?.type).toBe('turn_done')
      expect(done?.type === 'turn_done' && done.cancelled).not.toBe(true)
      expect(done?.type === 'turn_done' && done.ok).toBe(false)
      expect(done?.type === 'turn_done' && done.error).toContain('could not be confirmed')
    } finally {
      manager.dispose()
    }
  })
})

describe('remote project privacy and cancellation', () => {
  it('operator hiding a discovered project filters it from snapshots across cache reloads and restores it locally', async () => {
    // Given a synced remote host with one discovered project
    const localState = makeTempDir('dsh-rp-ignore-local-')
    const remoteDsh = makeTempDir('dsh-rp-ignore-remote-')
    seedFakeRemoteDshHome(remoteDsh)
    const engine = new FakeSshEngine([hostSummary('mac')], async (_alias, _cmd, opts) => {
      return runLocalNodeScript(opts?.stdin ?? '')
    })
    const { manager } = setupManager(engine, localState, 'mac', remoteDsh)
    try {
      await manager.syncDevice('mac')
      expect(manager.listDevices()[0]?.projects[0]?.title).toBe('demo-app')

      // When the operator hides that project in local config
      manager.patchDeviceConfig({ alias: 'mac', ignoredProjects: [{ path: '/srv/demo-app', title: 'demo-app' }] })

      // Then list and sync projections keep it hidden
      expect(manager.listDevices()[0]?.projects).toEqual([])
      const synced = await manager.syncDevice('mac', { force: true })
      expect(synced.projects).toEqual([])

      // And a fresh manager reading the cache keeps it hidden without connecting
      const beforeReloadCalls = engine.execCalls
      const reloaded = new RemoteProjectsManager(engine as unknown as SshEngine, {
        store: new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json')),
      })
      try {
        expect(reloaded.listDevices()[0]?.projects).toEqual([])
        expect(engine.execCalls).toBe(beforeReloadCalls)

        // When the operator restores it from the local ignore list, cached metadata is visible again
        reloaded.patchDeviceConfig({ alias: 'mac', ignoredProjects: [] })
        expect(reloaded.listDevices()[0]?.projects[0]?.title).toBe('demo-app')
        expect(engine.execCalls).toBe(beforeReloadCalls)
      } finally {
        reloaded.dispose()
      }
    } finally {
      manager.dispose()
    }
  })

  it('operator cancelling a sync aborts the transport without recording a device error', async () => {
    // Given a remote probe that stays pending until its transport signal aborts
    const localState = makeTempDir('dsh-rp-cancel-local-')
    let transportSignal: AbortSignal | undefined
    let started: (() => void) | undefined
    const probeStarted = new Promise<void>((resolve) => { started = resolve })
    const engine = new FakeSshEngine([hostSummary('mac')], async (_alias, _cmd, opts) => {
      transportSignal = opts?.signal
      started?.()
      return new Promise<StreamExecResult>((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => { reject(new Error('transport aborted')) }, { once: true })
      })
    })
    const { manager } = setupManager(engine, localState, 'mac', makeTempDir('dsh-rp-cancel-remote-'))
    try {
      const abort = new AbortController()
      const pending = manager.syncDevice('mac', { force: true, signal: abort.signal })
      await probeStarted

      // When the caller cancels the pending sync
      abort.abort()
      await expect(pending).rejects.toThrow('operation aborted')

      // Then the transport saw the abort and the device is not marked failed or backed off
      expect(transportSignal?.aborted).toBe(true)
      const device = manager.listDevices()[0]
      expect(device?.status).toBe('idle')
      expect(device?.error).toBeUndefined()
      expect(device?.nextRetryAt).toBeUndefined()
    } finally {
      manager.dispose()
    }
  })
})
