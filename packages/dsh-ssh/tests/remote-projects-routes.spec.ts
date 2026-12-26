import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { WebSocket } from 'ws'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SshEngine, StreamExecOptions, StreamExecResult } from '../src/engine.ts'
import { SSH_API, type RemoteProjectsServerFrame, type SshHostSummary } from '../src/protocol.ts'
import { RemoteProjectsConfigStore } from '../src/remote-projects/config-store.ts'
import { RemoteProjectsManager } from '../src/remote-projects/manager.ts'
import { makeRoutes } from '../src/routes.ts'
import { HostStore } from '../src/store.ts'
import { createTestSecretVault } from './helpers/secret-vault.ts'

function runLocalNodeScript(stdin: string | Buffer, env: NodeJS.ProcessEnv = process.env): Promise<StreamExecResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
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
        durationMs: Date.now() - started,
        truncated: false,
      })
    })
    child.stdin.end(stdin)
  })
}

function httpJson(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) as Record<string, unknown> : {} })
        })
      },
    )
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function httpRaw(
  port: number,
  method: string,
  path: string,
  body: Buffer,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: { 'content-length': String(body.length), ...headers },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) as Record<string, unknown> : {} })
        })
      },
    )
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

async function connectProjectsStream(port: number): Promise<{
  ws: WebSocket
  received: RemoteProjectsServerFrame[]
  waitFor: (predicate: () => boolean) => Promise<void>
}> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${SSH_API.projectsStream}`)
  const received: RemoteProjectsServerFrame[] = []
  let notifyFrame: (() => void) | undefined
  const waitFor = async (predicate: () => boolean): Promise<void> => {
    while (!predicate()) {
      await new Promise<void>(resolve => { notifyFrame = resolve })
    }
  }
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  ws.on('message', (raw) => {
    received.push(JSON.parse(String(raw)) as RemoteProjectsServerFrame)
    const fn = notifyFrame
    notifyFrame = undefined
    fn?.()
  })
  return { ws, received, waitFor }
}

describe('remote projects HTTP routes and WebSocket stream', () => {
  let rootDir = ''
  let remoteDsh = ''
  let server: Server
  let port = 0
  let manager: RemoteProjectsManager
  let closeProjectsStream: () => void = () => undefined
  const sessionId = 'session-ws-01'
  const turnCommands: string[] = []
  const turnStdins: string[] = []

  const fakeHosts: SshHostSummary[] = [{
    alias: 'devbox',
    host: '10.0.0.8',
    port: 22,
    user: 'zcl',
    auth: 'key',
    keyReady: true,
    proxyJump: [],
    forwardAgent: false,
    tags: [],
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  }]

  beforeAll(async () => {
    rootDir = mkdtempSync(join(tmpdir(), 'dsh-rp-routes-'))
    remoteDsh = join(rootDir, 'remote-dsh')
    const storagesDir = join(remoteDsh, 'storages')
    const sessionDir = join(remoteDsh, 'sessions', '--srv-api--', sessionId)
    mkdirSync(storagesDir, { recursive: true })
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(join(storagesDir, 'workspace.json'), JSON.stringify({
      unit: 'workspace',
      global: { initialized: true, workspaceIds: ['w1'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: {
        workspaces: {
          w1: { path: '/srv/api', title: 'api', sessionIds: [sessionId], createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-16T00:00:00Z' },
        },
      },
    }))
    const events = [
      JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1797000000000, cwd: '/srv/api' }),
      JSON.stringify({ type: 'turn/start', seq: 1, time: 1797000000900, data: { turn: 1 } }),
      JSON.stringify({ type: 'user/message', seq: 2, time: 1797000001000, data: { content: 'ping from remote' } }),
      JSON.stringify({ type: 'assistant/message', seq: 3, time: 1797000002000, data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'pong from remote' }] } } }),
      JSON.stringify({ type: 'todo/write', seq: 4, time: 1797000002500, data: { todos: [{ content: 'probe', status: 'completed' }] } }),
      JSON.stringify({ type: 'turn/end', seq: 5, time: 1797000003000, data: { turn: 1, reason: { kind: 'completed' } } }),
    ].join('\n')
    writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(events, 'utf8')))

    const stubEngine = {
      list: () => fakeHosts,
      find: (alias: string) => fakeHosts.find(h => h.alias === alias),
      dropAlias: () => undefined,
      execStream: async (_alias: string, cmd: string, opts?: StreamExecOptions): Promise<StreamExecResult> => {
        const stdinText = typeof opts?.stdin === 'string' ? opts.stdin : ''
        if (stdinText.trimStart().startsWith('{"prompt":')) {
          turnCommands.push(cmd)
          turnStdins.push(stdinText)
          const payload = JSON.parse(stdinText) as { images?: unknown[] }
          const replyText = Array.isArray(payload.images) && payload.images.length > 0 ? 'image reply' : 'live reply'
          const out = [
            JSON.stringify({ type: 'session', sessionId }),
            JSON.stringify({ type: 'text_delta', text: replyText }),
            JSON.stringify({ type: 'final', sessionId, text: replyText, reason: { kind: 'completed' } }),
          ].join('\n') + '\n'
          opts?.onStdout?.(Buffer.from(out, 'utf8'))
          return { success: true, exitCode: 0, timedOut: false, cancelled: false, stdout: Buffer.alloc(0), stderr: '', durationMs: 3, truncated: false }
        }
        if (stdinText.includes('scanSkillRoot')) {
          return runLocalNodeScript(stdinText, {
            ...process.env,
            HOME: rootDir,
            DSH_AGENTS_HOME: join(rootDir, '.agents'),
          })
        }
        return runLocalNodeScript(opts?.stdin ?? '')
      },
    } as unknown as SshEngine

    const hostStore = new HostStore(join(rootDir, 'hosts.json'), undefined, createTestSecretVault())
    const configStore = new RemoteProjectsConfigStore(join(rootDir, 'projects.json'), join(rootDir, 'cache.json'))
    manager = new RemoteProjectsManager(stubEngine, { store: configStore, watchIdleIntervalMs: 60_000 })

    hostStore.create({
      alias: 'devbox',
      host: '10.0.0.8',
      port: 22,
      user: 'zcl',
      auth: { kind: 'agent' },
    })

    const built = makeRoutes({
      store: hostStore,
      engine: stubEngine,
      stagingDir: join(rootDir, 'staging'),
      remoteProjects: manager,
    })
    closeProjectsStream = built.closeProjectsStream

    const byPath = new Map(built.routes.map(r => [r.path, r.handler]))
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      const handler = byPath.get(path)
      if (handler === undefined) {
        res.writeHead(404)
        res.end()
        return
      }
      void Promise.resolve(handler(req, res))
    })
    server.on('upgrade', (req, socket, head) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      if (path === built.projectsUpgrade.path) {
        built.projectsUpgrade.handler(req, socket, head)
        return
      }
      socket.destroy()
    })

    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port
        resolve()
      })
    })
  })

  afterAll(async () => {
    manager.dispose()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('operator rejects cross-origin HTTP requests while serving config, sync, and session reads on loopback', async () => {
    // Given a running loopback HTTP route table for remote projects
    const evilOrigin = await httpJson(port, 'GET', SSH_API.projects, undefined, { origin: 'https://evil.example' })

    // When configuring the host, syncing its projects, and reading the remote session over loopback
    const patched = await httpJson(port, 'PATCH', SSH_API.projectsConfig, {
      alias: 'devbox',
      enabled: true,
      dshHome: remoteDsh,
    })
    const synced = await httpJson(port, 'POST', SSH_API.projectsSync, { alias: 'devbox', force: true })
    const sessionRes = await httpJson(
      port,
      'GET',
      `${SSH_API.projectsSession}?alias=devbox&sessionId=${sessionId}&limit=10`,
    )

    // Then foreign origin is blocked with 403 while loopback endpoints return synced projects and session items
    expect(evilOrigin.status).toBe(403)
    expect(patched.status).toBe(200)
    expect(synced.status).toBe(200)
    const device = synced.body.device as { projects: Array<{ title: string }> }
    expect(device.projects[0]?.title).toBe('api')

    expect(sessionRes.status).toBe(200)
    const page = sessionRes.body.page as {
      items: Array<{ text: string }>
      turns?: Array<{ turn: number; reason?: string }>
      todos?: Array<{ content: string; status: string }>
    }
    expect(page.items.map(i => i.text)).toEqual(['ping from remote', 'pong from remote'])
    expect(page.turns).toEqual([{ turn: 1, startedAt: 1797000000900, endedAt: 1797000003000, reason: 'completed' }])
    expect(page.todos).toEqual([{ content: 'probe', status: 'completed' }])
  })

  it('operator reading and editing remote project files and inspecting remote git changes stays inside the working directory', async () => {
    // Given a local git repository standing in for a remote project
    const projDir = join(rootDir, 'git-proj')
    mkdirSync(join(projDir, 'src'), { recursive: true })
    writeFileSync(join(projDir, 'src', 'a.ts'), 'export const value = 1\n', 'utf8')
    execFileSync('git', ['init', '-q'], { cwd: projDir, timeout: 10_000, killSignal: 'SIGKILL' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projDir, timeout: 10_000, killSignal: 'SIGKILL' })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: projDir, timeout: 10_000, killSignal: 'SIGKILL' })
    execFileSync('git', ['add', '.'], { cwd: projDir, timeout: 10_000, killSignal: 'SIGKILL' })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: projDir, timeout: 10_000, killSignal: 'SIGKILL' })
    writeFileSync(join(projDir, 'src', 'a.ts'), 'export const value = 2\n', 'utf8')

    // When the operator reads, writes, escapes, and inspects git through the routes
    const read = await httpJson(
      port,
      'GET',
      `${SSH_API.projectsFileContent}?alias=devbox&cwd=${encodeURIComponent(projDir)}&path=${encodeURIComponent('src/a.ts')}`,
    )
    // Then file access stays inside the working directory and git returns the edit diff
    expect(read.status).toBe(200)
    expect((read.body.file as { content: string }).content).toBe('export const value = 2\n')

    const write = await httpJson(port, 'POST', SSH_API.projectsFileContent, {
      alias: 'devbox',
      cwd: projDir,
      path: 'src/a.ts',
      content: 'export const value = 3\n',
    })
    expect(write.status).toBe(200)
    expect((write.body.result as { size: number }).size).toBe('export const value = 3\n'.length)

    const escaped = await httpJson(
      port,
      'GET',
      `${SSH_API.projectsFileContent}?alias=devbox&cwd=${encodeURIComponent(projDir)}&path=${encodeURIComponent('../outside.ts')}`,
    )
    expect(escaped.status).toBe(400)

    const git = await httpJson(
      port,
      'GET',
      `${SSH_API.projectsGit}?alias=devbox&cwd=${encodeURIComponent(projDir)}&path=${encodeURIComponent('src/a.ts')}`,
    )
    expect(git.status).toBe(200)
    const gitState = git.body.git as {
      repo: boolean
      branch?: string
      files: Array<{ path: string; status: string }>
      diff?: string
    }
    expect(gitState.repo).toBe(true)
    expect(gitState.files.some(file => file.path === 'src/a.ts')).toBe(true)
    expect(gitState.diff).toContain('export const value = 3')
  })

  it('operator subscribing over WebSocket receives initial snapshot, pong heartbeat, and live turn stream frames', async () => {
    // Given an authenticated loopback WebSocket connected to /api/dsh-ssh/projects/stream
    const { ws, received, waitFor } = await connectProjectsStream(port)

    // When sending ping, subscribe, and an interactive remote turn prompt
    ws.send(JSON.stringify({ type: 'ping' }))
    ws.send(JSON.stringify({ type: 'subscribe', alias: 'devbox', sessionId, limit: 10 }))
    await waitFor(() => received.some(f => f.type === 'pong') && received.some(f => f.type === 'snapshot'))

    ws.send(JSON.stringify({
      type: 'send',
      requestId: 'req-ws-1',
      alias: 'devbox',
      cwd: '/srv/api',
      sessionId,
      prompt: 'check logs',
    }))
    await waitFor(() => received.some(f => f.type === 'turn_done' && f.requestId === 'req-ws-1'))
    ws.close()

    // Then the WebSocket delivers pong, the full session snapshot, streamed delta event, and completed turn_done
    const snap = received.find(f => f.type === 'snapshot')
    expect(snap?.type === 'snapshot' && snap.page.items.length).toBe(2)
    expect(received.some(f => f.type === 'turn_event' && f.event.kind === 'delta' && f.event.text === 'live reply')).toBe(true)
    expect(received.some(f => f.type === 'turn_done' && f.ok && f.finalText === 'live reply')).toBe(true)
  })

  it('operator querying /projects/files and sending a WS turn with model override gets file matches and forwards --patch', async () => {
    // Given a temp project folder and an open WebSocket connection to /projects/stream
    const projDir = join(rootDir, 'files-proj')
    mkdirSync(join(projDir, 'src'), { recursive: true })
    writeFileSync(join(projDir, 'src', 'index.ts'), 'export const ok = true\n', 'utf8')
    const { ws, received, waitFor } = await connectProjectsStream(port)

    // When fetching /projects/files and sending a WS turn specifying provider, model, and reasoningEffort
    const filesRes = await httpJson(
      port,
      'GET',
      `${SSH_API.projectsFiles}?alias=devbox&cwd=${encodeURIComponent(projDir)}&q=index`,
    )
    ws.send(JSON.stringify({
      type: 'send',
      requestId: 'req-model-override-1',
      alias: 'devbox',
      cwd: projDir,
      sessionId,
      prompt: 'review index',
      permissionMode: 'workspace-write',
      provider: 'anthropic',
      model: 'claude-4',
      reasoningEffort: 'high',
    }))
    await waitFor(() => received.some(f => f.type === 'turn_done' && f.requestId === 'req-model-override-1'))
    ws.close()

    // Then /projects/files returns src/index.ts and the launcher receives the model override and permission config
    expect(filesRes.status).toBe(200)
    const files = filesRes.body.files as Array<{ path: string; kind: string }>
    expect(files.some(f => f.path === 'src/index.ts' && f.kind === 'file')).toBe(true)
    const lastCmd = turnCommands[turnCommands.length - 1] ?? ''
    const lastPayload = JSON.parse(turnStdins[turnStdins.length - 1] ?? '{}') as { config?: Record<string, string> }
    expect(lastCmd).toContain('node -e')
    expect(lastPayload.config).toMatchObject({
      permissionMode: 'workspace-write',
      provider: 'anthropic',
      model: 'claude-4',
      reasoningEffort: 'high',
    })
  })

    it('operator closing the browser WebSocket keeps remote turns running while explicit cancel still stops them', async () => {
    // Given a WebSocket stream route backed by a manager tracking an in-flight remote turn
    const cancelCalls: string[] = []
    const stoppedWatches: string[] = []
    let releaseTurn!: () => void
    const turnGate = new Promise<void>(resolve => { releaseTurn = resolve })
    const fakeManager = {
      startWatch: async (key: string) => { void key },
      stopWatch: (key: string) => { stoppedWatches.push(key) },
      runRemoteTurn: async (params: { requestId: string; alias: string; cwd: string }, send: (frame: RemoteProjectsServerFrame) => void) => {
        send({ type: 'turn_started', requestId: params.requestId, runId: 'run-persist-1', alias: params.alias, cwd: params.cwd })
        await turnGate
      },
      cancelTurn: (runId: string) => { cancelCalls.push(runId); return true },
      cancelDetachedSession: async () => false,
      cancelRemoteSession: async () => true,
    }
    const staging = mkdtempSync(join(tmpdir(), 'dsh-rp-ws-detach-'))
    const built = makeRoutes({
      store: {} as never,
      engine: {} as never,
      stagingDir: staging,
      remoteProjects: fakeManager as unknown as RemoteProjectsManager,
    })
    const localServer = createServer()
    localServer.on('upgrade', (req, socket, head) => {
      built.projectsUpgrade.handler(req, socket, head)
    })
    await new Promise<void>(resolve => localServer.listen(0, '127.0.0.1', () => resolve()))
    const localPort = (localServer.address() as AddressInfo).port
    const openClient = async () => {
      const ws = new WebSocket('ws://127.0.0.1:' + localPort + SSH_API.projectsStream)
      const received: RemoteProjectsServerFrame[] = []
      let notifyFrame: (() => void) | undefined
      ws.on('message', (raw) => {
        received.push(JSON.parse(String(raw)) as RemoteProjectsServerFrame)
        const fn = notifyFrame
        notifyFrame = undefined
        fn?.()
      })
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve())
        ws.once('error', reject)
      })
      const waitFor = async (predicate: () => boolean): Promise<void> => {
        while (!predicate()) await new Promise<void>(resolve => setImmediate(resolve))
      }
      return { ws, received, waitFor }
    }

    try {
      // When the client starts a turn and closes its WebSocket before the turn finishes
      const first = await openClient()
      first.ws.send(JSON.stringify({ type: 'subscribe', alias: 'devbox', sessionId: sessionId }))
      first.ws.send(JSON.stringify({ type: 'send', requestId: 'req-ws-detach', alias: 'devbox', cwd: '/srv/api', sessionId, prompt: 'render long video' }))
      await first.waitFor(() => first.received.some(f => f.type === 'turn_started'))
      first.ws.close()
      await once(first.ws, 'close')
      await first.waitFor(() => stoppedWatches.length >= 1)

      // Then no turn cancellation happened for the socket close, while explicit cancel on a fresh socket still works
      expect(cancelCalls).toEqual([])
      expect(stoppedWatches.length).toBeGreaterThanOrEqual(1)

      // When the operator sends an explicit cancel from a fresh WebSocket that never saw turn_started
      const second = await openClient()
      try {
        second.ws.send(JSON.stringify({ type: 'cancel', runId: 'run-persist-1' }))
        second.ws.send(JSON.stringify({ type: 'ping' }))
        await second.waitFor(() => second.received.some(f => f.type === 'pong'))
        expect(cancelCalls).toEqual(['run-persist-1'])
      } finally {
        second.ws.close()
      }
    } finally {
      releaseTurn()
      built.closeProjectsStream()
      await new Promise<void>(resolve => localServer.close(() => resolve()))
      rmSync(staging, { recursive: true, force: true })
    }
  })

  it('operator cancelling an untracked runId falls back to session-level detached cancellation', async () => {
    // Given a stream route whose manager no longer tracks the local runId but receives session info
    const localCalls: string[] = []
    const detachedCalls: Array<{ alias: string; sessionId: string }> = []
    const fakeManager = {
      startWatch: async () => undefined,
      stopWatch: () => undefined,
      cancelTurn: (runId: string) => { localCalls.push(runId); return false },
      cancelDetachedSession: async (alias: string, sessionId: string) => { detachedCalls.push({ alias, sessionId }); return true },
      cancelRemoteSession: async () => true,
    }
    const staging = mkdtempSync(join(tmpdir(), 'dsh-rp-ws-cancel-fb-'))
    const built = makeRoutes({
      store: {} as never,
      engine: {} as never,
      stagingDir: staging,
      remoteProjects: fakeManager as unknown as RemoteProjectsManager,
    })
    const localServer = createServer()
    localServer.on('upgrade', (req, socket, head) => {
      built.projectsUpgrade.handler(req, socket, head)
    })
    await new Promise<void>(resolve => localServer.listen(0, '127.0.0.1', () => resolve()))
    const localPort = (localServer.address() as AddressInfo).port
    const ws = new WebSocket('ws://127.0.0.1:' + localPort + SSH_API.projectsStream)
    const received: RemoteProjectsServerFrame[] = []
    let notifyFrame: (() => void) | undefined
    ws.on('message', (raw) => {
      received.push(JSON.parse(String(raw)) as RemoteProjectsServerFrame)
      const fn = notifyFrame
      notifyFrame = undefined
      fn?.()
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })

    try {
      // When sending cancel with runId plus alias and sessionId followed by ping
      ws.send(JSON.stringify({ type: 'cancel', runId: 'run-gone-local', alias: 'devbox', sessionId }))
      ws.send(JSON.stringify({ type: 'ping' }))
      const waitFor = async (predicate: () => boolean): Promise<void> => {
        while (!predicate()) {
          await new Promise<void>(resolve => { notifyFrame = resolve })
        }
      }
      await waitFor(() => received.some(f => f.type === 'pong'))
      await new Promise<void>(resolve => setImmediate(resolve))

      // Then both local lookup and detached fallback were attempted
      expect(localCalls).toEqual(['run-gone-local'])
      expect(detachedCalls).toEqual([{ alias: 'devbox', sessionId }])
    } finally {
      ws.close()
      built.closeProjectsStream()
      await new Promise<void>(resolve => localServer.close(() => resolve()))
      rmSync(staging, { recursive: true, force: true })
    }
  })

  it('operator requesting /projects/image receives verified PNG bytes with sandbox headers and rejects unsafe paths', async () => {
    // Given a real PNG object stored in the remote host attachments/v1/objects directory
    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4YWODFTEMLQkAZZlQAVIPr1MAAAAASUVORK5CYII=', 'base64')
    const attHex = '850a58d24cb1f8e691425ba9e5190bd6f51c1003fc4d41ee064fa3407d78dacf'
    const attDir = join(remoteDsh, 'attachments', 'v1', 'objects', attHex.slice(0, 2))
    mkdirSync(attDir, { recursive: true })
    writeFileSync(join(attDir, attHex), pngBytes)

    // When fetching the attachment via GET /api/dsh-ssh/projects/image and probing an invalid path
    const fetchRaw = (reqPath: string) => new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: reqPath }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
      })
      req.on('error', reject)
      req.end()
    })
    const okRes = await fetchRaw(`${SSH_API.projectsImage}?alias=devbox&source=attachment&attachmentId=${encodeURIComponent(`sha256:${attHex}`)}`)
    const badRes = await fetchRaw(`${SSH_API.projectsImage}?alias=devbox&source=path&path=%2Fetc%2Fpasswd`)

    // Then the valid image streams with raster Content-Type, nosniff, sandbox CSP, immutable cache, and bad path gets 400
    expect(okRes.status).toBe(200)
    expect(okRes.headers['content-type']).toBe('image/png')
    expect(okRes.headers['x-content-type-options']).toBe('nosniff')
    expect(okRes.headers['content-security-policy']).toBe("default-src 'none'; sandbox")
    expect(String(okRes.headers['cache-control'])).toContain('immutable')
    expect(okRes.body.equals(pngBytes)).toBe(true)
    expect(badRes.status).toBe(400)
  })

  it('operator listing remote skills and uploading prompt images over HTTP can then send an image-only WS turn', async () => {
    // Given a remote skill root in the fake HOME and a valid PNG posted to the prompt-image route
    mkdirSync(join(rootDir, '.agents', 'skills', 'remote-skill'), { recursive: true })
    writeFileSync(
      join(rootDir, '.agents', 'skills', 'remote-skill', 'SKILL.md'),
      '---\nname: remote-skill\ndescription: Remote only skill\n---\n',
      'utf8',
    )
    const skillsRes = await httpJson(
      port,
      'GET',
      `${SSH_API.projectsSkills}?alias=devbox&cwd=${encodeURIComponent('/srv/api')}`,
    )
    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4YWODFTEMLQkAZZlQAVIPr1MAAAAASUVORK5CYII=', 'base64')
    const uploadRes = await httpRaw(port, 'POST', SSH_API.projectsPromptImage, pngBytes, {
      'content-type': 'image/png',
      'x-image-name': encodeURIComponent('shot.png'),
    })
    const badTypeRes = await httpRaw(port, 'POST', SSH_API.projectsPromptImage, pngBytes, {
      'content-type': 'image/jpeg',
    })
    const discardedRes = await httpRaw(port, 'POST', SSH_API.projectsPromptImage, pngBytes, {
      'content-type': 'image/png',
    })
    const discardedId = (discardedRes.body.image as { id: string }).id
    const deleteRes = await httpJson(port, 'DELETE', `${SSH_API.projectsPromptImage}?id=${encodeURIComponent(discardedId)}`)
    const image = uploadRes.body.image as { id: string; mediaType: string; bytes: number; name?: string }

    // When the client sends an image-only turn referencing the uploaded image id over the WebSocket
    const { ws, received, waitFor } = await connectProjectsStream(port)
    ws.send(JSON.stringify({
      type: 'send',
      requestId: 'req-image-ws-1',
      alias: 'devbox',
      cwd: '/srv/api',
      sessionId,
      prompt: '',
      images: [image.id],
    }))
    await waitFor(() => received.some(f => f.type === 'turn_done' && f.requestId === 'req-image-ws-1'))
    ws.close()

    // Then the skill catalog, image upload, media-type rejection, and image turn payload all behave as contracted
    expect(skillsRes.status).toBe(200)
    expect(skillsRes.body.skills).toEqual([
      { name: 'remote-skill', description: 'Remote only skill', userInvocable: true, modelInvocable: true },
    ])
    expect(uploadRes.status).toBe(201)
    expect(image).toMatchObject({ mediaType: 'image/png', bytes: pngBytes.length, name: 'shot.png' })
    expect(badTypeRes.status).toBe(415)
    expect(deleteRes.status).toBe(200)
    const lastStdin = turnStdins[turnStdins.length - 1] ?? ''
    const payload = JSON.parse(lastStdin) as {
      prompt: string
      images: Array<{ mediaType: string; data: string; name?: string }>
    }
    expect(payload.prompt).toBe('')
    expect(payload.images).toEqual([{
      type: 'image',
      mediaType: 'image/png',
      data: pngBytes.toString('base64'),
      name: 'shot.png',
    }])
    expect(received.some(f => f.type === 'turn_done' && f.ok && f.finalText === 'image reply')).toBe(true)
  })

  it('operator sending malformed WS frames receives structured error, PATCH host invalidates cached snapshot, and route teardown closes open WS clients', async () => {
    // Given an open WebSocket client and a previously synced cached snapshot for devbox
    const { ws, received, waitFor } = await connectProjectsStream(port)

    // When sending an incomplete send frame, patching host connection fields, and invoking closeProjectsStream
    ws.send(JSON.stringify({ type: 'send', requestId: 'bad-req-1', alias: 'devbox' }))
    await waitFor(() => received.some(f => f.type === 'error' && f.requestId === 'bad-req-1'))

    const patchRes = await httpJson(port, 'PATCH', `${SSH_API.hosts}?alias=devbox`, { host: '10.0.0.21' })
    const afterList = await httpJson(port, 'GET', SSH_API.projects)
    const closedPromise = new Promise<number>(resolve => {
      ws.once('close', code => { resolve(code) })
    })
    closeProjectsStream()
    const closeCode = await closedPromise

    // Then malformed send returns an error frame, PATCH invalidates devbox snapshot while preserving enabled config, and WS closes with 1001
    expect(received.some(f => f.type === 'error' && f.requestId === 'bad-req-1')).toBe(true)
    expect(patchRes.status).toBe(200)
    const devices = afterList.body.devices as Array<{ alias: string; enabled: boolean; status: string }>
    const dev = devices.find(d => d.alias === 'devbox')
    expect(dev?.enabled).toBe(true)
    expect(dev?.status).toBe('idle')
    expect(closeCode).toBe(1001)
  })
})

describe('remote projects sync route cancellation', () => {
  it('operator aborting the sync request aborts the signal handed to the project manager', async () => {
    // Given a sync route whose manager waits until the request signal aborts
    let observedSignal: AbortSignal | undefined
    let markStarted!: () => void
    let markAborted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const aborted = new Promise<void>(resolve => { markAborted = resolve })
    const fakeManager = {
      syncAll: async (options: { signal?: AbortSignal }) => {
        observedSignal = options.signal
        markStarted()
        return await new Promise<never>((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => {
            markAborted()
            reject(new Error('operation aborted'))
          }, { once: true })
        })
      },
      syncDevice: async () => { throw new Error('not used') },
      listDevices: () => [],
      getConfig: () => ({ version: 1, devices: [] }),
    }
    const staging = mkdtempSync(join(tmpdir(), 'dsh-rp-sync-abort-'))
    const built = makeRoutes({
      store: {} as never,
      engine: {} as never,
      stagingDir: staging,
      remoteProjects: fakeManager as unknown as RemoteProjectsManager,
    })
    const byPath = new Map(built.routes.map(route => [route.path, route.handler]))
    const localServer = createServer((req, res) => {
      const handler = byPath.get(new URL(req.url ?? '/', 'http://localhost').pathname)
      if (handler === undefined) {
        res.writeHead(404)
        res.end()
        return
      }
      void Promise.resolve(handler(req, res))
    })
    await new Promise<void>(resolve => localServer.listen(0, '127.0.0.1', () => resolve()))
    const localPort = (localServer.address() as AddressInfo).port
    const abort = new AbortController()

    try {
      // When the browser aborts its pending POST /projects/sync request
      const request = fetch(`http://127.0.0.1:${localPort}${SSH_API.projectsSync}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ force: true }),
        signal: abort.signal,
      })
      await started
      abort.abort()
      await expect(request).rejects.toThrow()

      // Then the server-side handler observes aborted on the signal passed to manager.syncAll
      await aborted
      expect(observedSignal?.aborted).toBe(true)
    } finally {
      built.closeProjectsStream()
      await new Promise<void>(resolve => localServer.close(() => resolve()))
      rmSync(staging, { recursive: true, force: true })
    }
  })
})
