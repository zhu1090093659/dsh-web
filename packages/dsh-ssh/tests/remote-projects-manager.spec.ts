import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import type { SshEngine, StreamExecOptions, StreamExecResult } from '../src/engine.ts'
import type { RemoteProjectsServerFrame, SshHostSummary } from '../src/protocol.ts'
import { RemoteProjectsConfigStore } from '../src/remote-projects/config-store.ts'
import { RemoteProjectsManager } from '../src/remote-projects/manager.ts'
import { ENVELOPE_PREFIX } from '../src/remote-projects/remote-scripts.ts'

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

function runLocalNodeScript(stdin: string | Buffer): Promise<StreamExecResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const child = spawn(process.execPath, ['-'], { stdio: ['pipe', 'pipe', 'pipe'] })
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

describe('RemoteProjectsManager discovery, caching, and streaming', () => {
  it('operator syncing a remote host discovers workspaces, caches metadata, and uses unchanged fingerprint fast path', async () => {
    // Given a remote DSH home populated with workspaces, projcache, and zstd session logs
    const localState = makeTempDir('dsh-rp-local-')
    const remoteDsh = makeTempDir('dsh-rp-remote-')
    const { sessionId } = seedFakeRemoteDshHome(remoteDsh)

    const engine = new FakeSshEngine([hostSummary('mac')], async (_alias, _cmd, opts) => {
      return runLocalNodeScript(opts?.stdin ?? '')
    })
    const store = new RemoteProjectsConfigStore(
      join(localState, 'projects.json'),
      join(localState, 'cache.json'),
    )
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
    manager.patchDeviceConfig({ alias: 'mac', enabled: true, dshHome: remoteDsh })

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
    const store = new RemoteProjectsConfigStore(
      join(localState, 'projects.json'),
      join(localState, 'cache.json'),
    )
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
    manager.patchDeviceConfig({ alias: 'mac', enabled: true, dshHome: remoteDsh })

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
})
