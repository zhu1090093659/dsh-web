import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import type { SshEngine } from '../src/engine.ts'
import type { ExecChannel } from '../src/engine/stream-exec.ts'
import type { SshHostSummary } from '../src/protocol.ts'
import { RemoteProjectsConfigStore } from '../src/remote-projects/config-store.ts'
import { RemoteProjectsManager } from '../src/remote-projects/manager.ts'
import { waitFor } from './support/wait.ts'
import { posixPathForShell, runPosixSh, spawnPosixSh } from '../../../shared/testing/posix-shell.ts'

function hostSummary(alias: string): SshHostSummary {
  return {
    alias,
    host: alias + '.lan',
    port: 22,
    user: 'operator',
    auth: 'key',
    keyReady: true,
    proxyJump: [],
    forwardAgent: false,
    tags: [],
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  }
}

interface ExecLike {
  success: boolean
  exitCode: number | null
  timedOut: boolean
  cancelled: boolean
  stdout: string
  stderr: string
  durationMs: number
  truncated: boolean
}

function okExec(stdout = ''): ExecLike {
  return { success: true, exitCode: 0, timedOut: false, cancelled: false, stdout, stderr: '', durationMs: 0, truncated: false }
}

function runNodeScript(stdin: string | Buffer): Promise<{ success: boolean; exitCode: number | null; timedOut: boolean; cancelled: boolean; stdout: Buffer; stderr: string; durationMs: number; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({
        success: code === 0,
        exitCode: code,
        timedOut: false,
        cancelled: false,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err).toString('utf8'),
        durationMs: 0,
        truncated: false,
      })
    })
    child.stdin.end(stdin)
  })
}

function unquoteShell(raw: string): string {
  const value = raw.trim()
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).split("'\\''").join("'")
  return value
}

function shellRemotePath(localPath: string): string {
  const normalized = posixPathForShell(localPath)
  if (process.platform === 'win32' && /^[A-Za-z]:\//.test(normalized)) return '/' + normalized[0]!.toLowerCase() + normalized.slice(2)
  return normalized
}

function localFromShellPath(remotePath: string): string {
  if (process.platform === 'win32' && /^\/[A-Za-z]\//.test(remotePath)) return remotePath[1]!.toUpperCase() + ':' + remotePath.slice(2)
  return remotePath
}

function channelFromChild(child: ChildProcess): ExecChannel {
  const data = new Set<(chunk: Buffer) => void>()
  const stderr = new Set<(chunk: Buffer) => void>()
  const errors = new Set<(error: Error) => void>()
  const closes = new Set<(code: number | null) => void>()
  let closed = false
  child.stdout?.on('data', (chunk: Buffer) => { for (const listener of data) listener(chunk) })
  child.stderr?.on('data', (chunk: Buffer) => { for (const listener of stderr) listener(chunk) })
  child.on('error', (error) => {
    closed = true
    for (const listener of errors) listener(error)
    for (const listener of closes) listener(null)
  })
  child.on('close', (code) => {
    closed = true
    for (const listener of closes) listener(code)
  })
  return {
    write(text) { return child.stdin?.write(text) ?? false },
    end() { child.stdin?.end() },
    close() { try { child.kill('SIGTERM') } catch { /* already closed */ } },
    get closed() { return closed },
    onData(listener) { data.add(listener) },
    onStderr(listener) { stderr.add(listener) },
    onError(listener) { errors.add(listener) },
    onClose(listener) { closes.add(listener) },
  }
}

class LocalWorkerEngine {
  readonly hosts: SshHostSummary[]
  execStreamCalls = 0
  uploadCalls = 0
  openCalls = 0
  closedChannels = 0
  failOpen = false
  remoteHome = ''
  private seq = 0

  constructor(private readonly tempDir: string) {
    this.hosts = [hostSummary('hostbox')]
  }

  private env(): NodeJS.ProcessEnv {
    return this.remoteHome === '' ? {} : { DSH_HOME: shellRemotePath(this.remoteHome) }
  }

  list(): SshHostSummary[] { return this.hosts }
  find(alias: string): SshHostSummary | undefined { return this.hosts.find(host => host.alias === alias) }

  async exec(_alias: string, command: string): Promise<ExecLike> {
    if (command.startsWith('mktemp ')) {
      const local = join(this.tempDir, `worker-${this.seq}.js`)
      this.seq += 1
      writeFileSync(local, '')
      return okExec(shellRemotePath(local) + '\n')
    }
    if (command.startsWith('rm -f -- ')) {
      rmSync(localFromShellPath(unquoteShell(command.slice('rm -f -- '.length))), { force: true })
      return okExec()
    }
    const res = runPosixSh(command, { env: this.env(), timeoutMs: 10_000 })
    if (res.error) throw res.error
    return { success: res.status === 0, exitCode: res.status, timedOut: false, cancelled: false, stdout: res.stdout.toString('utf8'), stderr: res.stderr.toString('utf8'), durationMs: 0, truncated: false }
  }

  async execStream(_alias: string, command: string, options?: { stdin?: string | Buffer }) {
    this.execStreamCalls += 1
    if (command.startsWith('cat > ')) {
      this.uploadCalls += 1
      const remote = unquoteShell(command.slice('cat > '.length))
      writeFileSync(localFromShellPath(remote), String(options?.stdin ?? ''))
      return { ...okExec(), stdout: Buffer.alloc(0) }
    }
    return await runNodeScript(options?.stdin ?? '')
  }

  async openExecChannel(_alias: string, command: string): Promise<ExecChannel> {
    this.openCalls += 1
    if (this.failOpen) throw new Error('worker open refused')
    const channel = channelFromChild(spawnPosixSh(command, { env: this.env() }))
    channel.onClose(() => { this.closedChannels += 1 })
    return channel
  }
}

function seedRemoteHome(root: string): { sessionId: string } {
  const projectPath = '/srv/worker-demo'
  const sessionId = 'session-worker-001'
  const projCacheDir = join(root, 'storages', 'session_projcache', 'sessions')
  const sessionDir = join(root, 'sessions', '--srv-worker-demo--', sessionId)
  mkdirSync(projCacheDir, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(join(root, 'profiles'), { recursive: true })
  writeFileSync(join(root, 'storages', 'workspace.json'), JSON.stringify({
    global: { workspaceIds: ['ws-1'], pinnedSessionIds: [], archivedSessionIds: [] },
    tables: { workspaces: { 'ws-1': { path: projectPath, title: 'worker-demo', sessionIds: [sessionId] } } },
  }))
  writeFileSync(join(projCacheDir, sessionId + '.json'), JSON.stringify({
    record: {
      identity: { cwd: projectPath, createdAt: 1797000000000 },
      rows: {
        title: { val: 'Worker session' },
        workingDirectory: { val: projectPath },
        sessionListMetadata: { val: { blank: false, lastPromptAt: 1797100000000 } },
      },
    },
  }))
  const events = [
    JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1797000000000, cwd: projectPath }),
    JSON.stringify({ type: 'session/title', seq: 1, time: 1797000001000, data: { title: 'Worker session' } }),
    JSON.stringify({ type: 'turn/start', seq: 2, time: 1797000002000, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 3, time: 1797000003000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello worker' }] } }),
    JSON.stringify({ type: 'turn/end', seq: 4, time: 1797000004000, data: { turn: 1, reason: 'done' } }),
  ].join('\n')
  writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(events, 'utf8')))
  return { sessionId }
}

function makeManager(tempRoot: string, engine: LocalWorkerEngine): { manager: RemoteProjectsManager; remoteHome: string } {
  const localDir = join(tempRoot, 'local')
  const remoteHome = join(tempRoot, 'remote')
  mkdirSync(localDir, { recursive: true })
  seedRemoteHome(remoteHome)
  engine.remoteHome = remoteHome
  const manager = new RemoteProjectsManager(engine as unknown as SshEngine, {
    store: new RemoteProjectsConfigStore(join(localDir, 'projects.json'), join(localDir, 'cache.json')),
  })
  manager.patchDeviceConfig({ alias: 'hostbox', enabled: true, dshHome: remoteHome })
  return { manager, remoteHome }
}

describe('SSH remote projects persistent worker', () => {
  it('operator syncing twice over a resident worker reuses the process and serves session reads without one-shot respawns', async () => {
    // Given a local fake remote host whose DSH home has one zstd session and a resident worker engine
    const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-ssh-worker-test-'))
    const engine = new LocalWorkerEngine(tempRoot)
    const { manager } = makeManager(tempRoot, engine)
    try {
      // When syncing twice and reading the discovered session through the manager
      const first = await manager.syncDevice('hostbox')
      const second = await manager.syncDevice('hostbox')
      const page = await manager.readSession({ alias: 'hostbox', sessionId: 'session-worker-001', limit: 10 })
      // Then both syncs are online, the worker stays one process, and no one-shot node probe ran
      expect(first.status).toBe('online')
      expect(second.status).toBe('online')
      expect(second.fingerprint).toBe(first.fingerprint)
      expect(first.projects).toHaveLength(1)
      expect(first.projects[0]?.sessions.map(session => session.id)).toEqual(['session-worker-001'])
      expect(page.items.some(item => item.kind === 'user' && item.text.includes('hello worker'))).toBe(true)
      expect(engine.openCalls).toBe(1)
      expect(engine.uploadCalls).toBe(1)
      expect(engine.execStreamCalls).toBe(1)
    } finally {
      manager.dispose()
      await waitFor(() => engine.closedChannels >= 1, 1000)
      expect(engine.closedChannels).toBeGreaterThanOrEqual(1)
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('operator syncing a DSH 0.4 workspace groups by its environment directory and keeps legacy path precedence', async () => {
    // Given a DSH 0.4 home with an environment-backed workspace, a legacy workspace that also names an environment, and a session outside both
    const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-ssh-worker-workspace-environment-'))
    const engine = new LocalWorkerEngine(tempRoot)
    const { manager, remoteHome } = makeManager(tempRoot, engine)
    try {
      writeFileSync(join(remoteHome, 'storages', 'workspace.json'), JSON.stringify({
        global: { workspaceIds: ['ws-env', 'ws-legacy'], pinnedSessionIds: [], archivedSessionIds: [] },
        tables: {
          workspaces: {
            'ws-env': { title: 'environment-demo', defaultEnvironmentId: 'env-1', sessionIds: ['session-worker-001'] },
            'ws-legacy': { title: 'legacy-demo', path: '/srv/legacy-demo', defaultEnvironmentId: 'env-2', sessionIds: [] },
          },
          environments: {
            'env-1': { resources: [{ kind: 'dir', path: '/srv/worker-demo' }, { kind: 'dir', path: '/srv/extra' }] },
            'env-2': { resources: [{ kind: 'dir', path: '/srv/environment-demo' }] },
          },
        },
      }))
      writeFileSync(join(remoteHome, 'storages', 'session_projcache', 'sessions', 'session-worker-002.json'), JSON.stringify({
        record: {
          identity: { cwd: '/srv/unrelated', createdAt: 1797000010000 },
          rows: {
            title: { val: 'Unrelated session' },
            sessionListMetadata: { val: { blank: false, lastPromptAt: 1797100010000 } },
          },
        },
      }))
      writeFileSync(join(remoteHome, 'storages', 'session_projcache', 'sessions', 'session-worker-003.json'), JSON.stringify({
        record: {
          identity: { cwd: '/srv/worker-demo', createdAt: 1797000020000 },
          rows: {
            title: { val: 'Workspace cwd session' },
            sessionListMetadata: { val: { blank: false, lastPromptAt: 1797100020000 } },
          },
        },
      }))
      // When the manager syncs the device through its resident worker
      const snapshot = await manager.syncDevice('hostbox')
      // Then the environment directory is the project root, legacy path still wins, and unmatched sessions stay ungrouped
      expect(snapshot.status).toBe('online')
      expect(snapshot.projects).toEqual([
        expect.objectContaining({
          id: 'ws-env',
          path: '/srv/worker-demo',
          title: 'environment-demo',
        }),
        expect.objectContaining({
          id: 'ws-legacy',
          path: '/srv/legacy-demo',
          title: 'legacy-demo',
          sessions: [],
        }),
      ])
      const environmentProject = snapshot.projects[0]
      expect(environmentProject?.sessions).toHaveLength(2)
      expect(environmentProject?.sessions).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'session-worker-001' }),
        expect.objectContaining({ id: 'session-worker-003', cwd: '/srv/worker-demo' }),
      ]))
      expect(snapshot.ungroupedSessions.map(session => session.id)).toEqual(['session-worker-002'])
    } finally {
      manager.dispose()
      await waitFor(() => engine.closedChannels >= 1, 1000)
      expect(engine.closedChannels).toBeGreaterThanOrEqual(1)
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('operator adding a remote session sees the worker watcher invalidate its cached probe', async () => {
    // Given a synced device with a resident worker watching the remote DSH home
    const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-ssh-worker-watch-'))
    const engine = new LocalWorkerEngine(tempRoot)
    const { manager, remoteHome } = makeManager(tempRoot, engine)
    try {
      const first = await manager.syncDevice('hostbox')
      expect(first.status).toBe('online')
      // When a new session directory and zstd log appear under the watched remote sessions root
      const newId = 'session-worker-002'
      const sessionDir = join(remoteHome, 'sessions', '--srv-worker-demo--', newId)
      mkdirSync(sessionDir, { recursive: true })
      writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(
        JSON.stringify({ type: 'session', version: 4, id: newId, cwd: '/srv/worker-demo', createdAt: 1797000005000 }) + '\n',
        'utf8',
      )))
      // Then the next probes stop short-circuiting and the new session is reported without a one-shot probe
      const found = await waitFor(async () => {
        const snapshot = await manager.syncDevice('hostbox')
        return snapshot.ungroupedSessions.some(session => session.id === newId)
          || snapshot.projects.some(project => project.sessions.some(session => session.id === newId))
      }, 3000)
      expect(found).toBe(true)
      expect(engine.execStreamCalls).toBe(1)
    } finally {
      manager.dispose()
      await waitFor(() => engine.closedChannels >= 1, 1000)
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('operator syncing when the worker cannot open still gets a one-shot probe snapshot', async () => {
    // Given a host whose persistent worker channel is refused at open time
    const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-ssh-worker-fallback-'))
    const engine = new LocalWorkerEngine(tempRoot)
    engine.failOpen = true
    const { manager } = makeManager(tempRoot, engine)
    try {
      // When syncing once through the manager
      const snapshot = await manager.syncDevice('hostbox')
      // Then the one-shot probe fallback still returns an online snapshot with the discovered session
      expect(snapshot.status).toBe('online')
      expect(snapshot.projects[0]?.sessions).toHaveLength(1)
      expect(engine.openCalls).toBe(1)
      expect(engine.execStreamCalls).toBe(2)
    } finally {
      manager.dispose()
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})
