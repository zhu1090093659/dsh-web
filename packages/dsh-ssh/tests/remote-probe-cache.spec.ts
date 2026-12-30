/**
 * Cold-start probe cache: the remote persisted snapshot plus POSIX shell stamp check
 * that lets a fresh host process answer the first probe without spawning remote node.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SshEngine, StreamExecOptions, StreamExecResult } from '../src/engine.ts'
import type { SshHostSummary } from '../src/protocol.ts'
import { RemoteProjectsConfigStore } from '../src/remote-projects/config-store.ts'
import { RemoteProjectsManager } from '../src/remote-projects/manager.ts'
import {
  buildIndexCacheCheckCommand,
  buildIndexProbeStdin,
  decodeFramedEnvelope,
  decodeIndexCacheCheck,
  INDEX_PROBE_CACHE_FILE,
  INDEX_PROBE_CACHE_VERSION,
  indexProbeCacheInputKey,
  type RemoteIndexProbeInput,
} from '../src/remote-projects/remote-scripts.ts'
import { createPrng } from '../../../shared/testing/pbt.ts'
import { posixPathForShell, runPosixSh } from '../../../shared/testing/posix-shell.ts'

const tempDirs: string[] = []

afterEach(() => {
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

function seedRemoteHome(root: string): { sessionPath: string; sessionId: string; projectPath: string } {
  const projectPath = '/srv/probe-cache'
  const sessionId = 'session-cache-001'
  const projCacheDir = join(root, 'storages', 'session_projcache', 'sessions')
  const sessionDir = join(root, 'sessions', '--srv-probe-cache--', sessionId)
  mkdirSync(projCacheDir, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(join(root, 'profiles'), { recursive: true })
  writeFileSync(join(root, 'storages', 'workspace.json'), JSON.stringify({
    global: { workspaceIds: ['ws-1'], pinnedSessionIds: [], archivedSessionIds: [] },
    tables: { workspaces: { 'ws-1': { path: projectPath, title: 'probe-cache', sessionIds: [sessionId] } } },
  }))
  writeFileSync(join(projCacheDir, sessionId + '.json'), JSON.stringify({
    record: {
      identity: { cwd: projectPath, createdAt: 1797000000000 },
      rows: {
        title: { val: 'Probe cache session' },
        workingDirectory: { val: projectPath },
        sessionListMetadata: { val: { blank: false, lastPromptAt: 1797100000000 } },
      },
    },
  }))
  const sessionPath = join(sessionDir, 'session.v4.jsonl')
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1797000000000, cwd: projectPath }),
    JSON.stringify({ type: 'user/message', seq: 1, time: 1797000001000, data: { content: [{ type: 'text', text: 'hello cache' }] } }),
  ]
  writeFileSync(sessionPath, lines.join('\n') + '\n')
  return { sessionPath, sessionId, projectPath }
}

function makeFakeDsh(root: string): string {
  const path = join(root, 'fake-dsh')
  writeFileSync(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  chmodSync(path, 0o755)
  return path
}

function nodeProbe(stdin: string | Buffer | undefined): StreamExecResult {
  const script = (typeof stdin === 'string' ? stdin : stdin?.toString('utf8') ?? '').replace('platform: process.platform', "platform: 'linux'")
  const res = spawnSync(process.execPath, ['-'], {
    windowsHide: true,
    input: script,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, DSH_HOME: '' },
  })
  if (res.error) throw res.error
  return {
    success: res.status === 0,
    exitCode: res.status,
    timedOut: false,
    cancelled: false,
    stdout: Buffer.from(res.stdout, 'utf8'),
    stderr: res.stderr,
    durationMs: 1,
    truncated: false,
  }
}

class ShellAwareEngine {
  readonly hosts: SshHostSummary[]
  nodeProbes = 0
  shellChecks = 0

  constructor(hosts: SshHostSummary[]) { this.hosts = hosts }
  list(): SshHostSummary[] { return this.hosts }
  find(alias: string): SshHostSummary | undefined { return this.hosts.find(host => host.alias === alias) }

  async execStream(_alias: string, command: string, options?: StreamExecOptions): Promise<StreamExecResult> {
    if (command.includes('DSH_SSH_PROBE_CACHE:')) {
      this.shellChecks += 1
      const res = runPosixSh(command, { maxBuffer: 16 * 1024 * 1024 })
      if (res.error) throw res.error
      return {
        success: res.status === 0,
        exitCode: res.status,
        timedOut: false,
        cancelled: false,
        stdout: res.stdout,
        stderr: res.stderr.toString('utf8'),
        durationMs: 1,
        truncated: false,
      }
    }
    this.nodeProbes += 1
    return nodeProbe(options?.stdin)
  }
}

function makeManager(store: RemoteProjectsConfigStore, engine: ShellAwareEngine, remoteHome: string, dshBin: string): RemoteProjectsManager {
  const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
  manager.patchDeviceConfig({ alias: 'box', enabled: true, dshHome: posixPathForShell(remoteHome), dshBin: posixPathForShell(dshBin) })
  return manager
}

describe('cold-start probe cache fast path', () => {
  it('operator restarting the host answers the first probe from the persisted remote snapshot without spawning node, then refetches after a session changes', async () => {
    // Given a remote home whose first full probe writes the persisted snapshot
    const root = makeTempDir('dsh-ssh-probe-cache-')
    const localState = join(root, 'local')
    mkdirSync(localState, { recursive: true })
    const remoteHome = join(root, 'remote')
    const { sessionPath, sessionId } = seedRemoteHome(remoteHome)
    const dshBin = makeFakeDsh(root)
    const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
    const firstEngine = new ShellAwareEngine([hostSummary('box')])
    const firstManager = makeManager(store, firstEngine, remoteHome, dshBin)
    const first = await firstManager.syncDevice('box')
    firstManager.dispose()
    expect(first.status).toBe('online')
    expect(first.projects[0]?.sessions[0]?.id).toBe(sessionId)
    expect(firstEngine.nodeProbes).toBe(1)
    expect(firstEngine.shellChecks).toBe(0)
    if (process.platform !== 'win32') expect(statSync(join(remoteHome, INDEX_PROBE_CACHE_FILE)).mode & 0o777).toBe(0o600)

    // When a fresh host process syncs the same device without any change
    const coldEngine = new ShellAwareEngine([hostSummary('box')])
    const coldManager = makeManager(store, coldEngine, remoteHome, dshBin)
    try {
      const cold = await coldManager.syncDevice('box')
      // Then the shell stamp check answers fresh and no node probe runs
      expect(cold.status).toBe('online')
      expect(cold.fingerprint).toBe(first.fingerprint)
      expect(cold.projects[0]?.sessions[0]?.id).toBe(sessionId)
      expect(coldEngine.shellChecks).toBe(1)
      expect(coldEngine.nodeProbes).toBe(0)

      // When a session file becomes newer than the snapshot
      const future = new Date(Date.now() + 60_000)
      utimesSync(sessionPath, future, future)
      const refreshed = await coldManager.syncDevice('box')
      // Then the stale verdict falls back to a full node probe
      expect(refreshed.status).toBe('online')
      expect(coldEngine.shellChecks).toBe(2)
      expect(coldEngine.nodeProbes).toBe(1)
    } finally {
      coldManager.dispose()
    }
  })

  it('operator whose remote snapshot is missing sees a miss that forces a full probe and rewrites the cache', async () => {
    // Given a synced device whose remote snapshot file was removed
    const root = makeTempDir('dsh-ssh-probe-miss-')
    const localState = join(root, 'local')
    mkdirSync(localState, { recursive: true })
    const remoteHome = join(root, 'remote')
    seedRemoteHome(remoteHome)
    const dshBin = makeFakeDsh(root)
    const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
    const firstEngine = new ShellAwareEngine([hostSummary('box')])
    const firstManager = makeManager(store, firstEngine, remoteHome, dshBin)
    const first = await firstManager.syncDevice('box')
    firstManager.dispose()
    unlinkSync(join(remoteHome, INDEX_PROBE_CACHE_FILE))

    // When a fresh host process syncs the device
    const coldEngine = new ShellAwareEngine([hostSummary('box')])
    const coldManager = makeManager(store, coldEngine, remoteHome, dshBin)
    try {
      const cold = await coldManager.syncDevice('box')
      // Then the miss forces a full scan instead of an unchanged short-circuit and the cache is recreated
      expect(cold.status).toBe('online')
      expect(cold.fingerprint).toBe(first.fingerprint)
      expect(coldEngine.shellChecks).toBe(1)
      expect(coldEngine.nodeProbes).toBe(1)
      expect(JSON.parse(readFileSync(join(remoteHome, INDEX_PROBE_CACHE_FILE), 'utf8')).version).toBe(INDEX_PROBE_CACHE_VERSION)
    } finally {
      coldManager.dispose()
    }
  })

  it('operator forcing a refresh or syncing a Windows remote never runs the POSIX shell stamp check', async () => {
    // Given a synced device with a persisted snapshot
    const root = makeTempDir('dsh-ssh-probe-skip-')
    const localState = join(root, 'local')
    mkdirSync(localState, { recursive: true })
    const remoteHome = join(root, 'remote')
    seedRemoteHome(remoteHome)
    const dshBin = makeFakeDsh(root)
    const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
    const firstEngine = new ShellAwareEngine([hostSummary('box')])
    const firstManager = makeManager(store, firstEngine, remoteHome, dshBin)
    const first = await firstManager.syncDevice('box')
    firstManager.dispose()

    // When the operator forces a refresh
    const forcedEngine = new ShellAwareEngine([hostSummary('box')])
    const forcedManager = makeManager(store, forcedEngine, remoteHome, dshBin)
    try {
      await forcedManager.syncDevice('box', { force: true })
      // Then no shell check runs and the node probe still refreshes
      expect(forcedEngine.shellChecks).toBe(0)
      expect(forcedEngine.nodeProbes).toBe(1)
    } finally {
      forcedManager.dispose()
    }

    // When the cached snapshot records a Windows remote
    store.writeCache([{ ...first, platform: 'win32' }])
    const winEngine = new ShellAwareEngine([hostSummary('box')])
    const winManager = makeManager(store, winEngine, remoteHome, dshBin)
    try {
      await winManager.syncDevice('box')
      // Then the POSIX shell check is skipped for the Windows remote
      expect(winEngine.shellChecks).toBe(0)
      expect(winEngine.nodeProbes).toBe(1)
    } finally {
      winManager.dispose()
    }
  })

  it('operator whose remote sessions root disappeared no longer gets the persisted snapshot', async () => {
    // Given a synced device whose remote snapshot exists and then the sessions root is removed
    const root = makeTempDir('dsh-ssh-probe-root-gone-')
    const localState = join(root, 'local')
    mkdirSync(localState, { recursive: true })
    const remoteHome = join(root, 'remote')
    seedRemoteHome(remoteHome)
    const dshBin = makeFakeDsh(root)
    const store = new RemoteProjectsConfigStore(join(localState, 'projects.json'), join(localState, 'cache.json'))
    const firstEngine = new ShellAwareEngine([hostSummary('box')])
    const firstManager = makeManager(store, firstEngine, remoteHome, dshBin)
    const first = await firstManager.syncDevice('box')
    firstManager.dispose()
    rmSync(join(remoteHome, 'sessions'), { recursive: true, force: true })

    // When a fresh host process runs the shell stamp check and syncs the device
    const coldEngine = new ShellAwareEngine([hostSummary('box')])
    const coldManager = makeManager(store, coldEngine, remoteHome, dshBin)
    try {
      const cold = await coldManager.syncDevice('box')
      // Then the vanished root invalidates the snapshot and a full probe recomputes the fingerprint
      expect(cold.status).toBe('online')
      expect(coldEngine.shellChecks).toBe(1)
      expect(coldEngine.nodeProbes).toBe(1)
      expect(cold.fingerprint).not.toBe(first.fingerprint)
    } finally {
      coldManager.dispose()
    }
  })
})

describe('probe cache shell command and envelope decoder', () => {
  it('operator with spaces and quotes in the remote home still gets a fresh stamp check', () => {
    // Given a remote home directory whose path contains a space and a single quote
    const root = makeTempDir('dsh-ssh-probe-quote-')
    const remoteHome = join(root, "dsh home's dir")
    seedRemoteHome(remoteHome)
    const dshBin = makeFakeDsh(root)
    const input: RemoteIndexProbeInput = { dshHome: posixPathForShell(remoteHome), dshBin: posixPathForShell(dshBin), pinnedProjects: [], maxSessionsPerProject: 60 }
    const probe = nodeProbe(buildIndexProbeStdin(input))
    expect(probe.success).toBe(true)
    const payload = decodeFramedEnvelope<{ ok: boolean; dshPath?: string; fingerprint?: string }>(probe.stdout).payload
    expect(payload.ok).toBe(true)

    // When the shell stamp check runs through the POSIX shell helper
    const res = runPosixSh(buildIndexCacheCheckCommand({ dshHome: input.dshHome, dshBin: input.dshBin }))
    expect(res.status).toBe(0)
    const decoded = decodeIndexCacheCheck(res.stdout.toString('utf8'), input)

    // Then the fresh verdict round-trips the probe payload
    expect(decoded?.status).toBe('fresh')
    if (decoded?.status !== 'fresh') throw new Error('expected a fresh verdict')
    expect(decoded.payload.fingerprint).toBe(payload.fingerprint)
    expect(decoded.payload.projects?.length).toBe(1)
  })

  it('operator without a remote snapshot gets a miss verdict from the shell check', () => {
    // Given an empty remote home
    const root = makeTempDir('dsh-ssh-probe-empty-')
    const remoteHome = join(root, 'remote')
    mkdirSync(remoteHome, { recursive: true })
    const input: RemoteIndexProbeInput = { dshHome: posixPathForShell(remoteHome), dshBin: posixPathForShell(makeFakeDsh(root)), pinnedProjects: [], maxSessionsPerProject: 60 }
    // When the shell stamp check runs
    const res = runPosixSh(buildIndexCacheCheckCommand({ dshHome: input.dshHome, dshBin: input.dshBin }))
    const stdout = res.stdout.toString('utf8')
    // Then it reports miss and the decoder agrees
    expect(res.status).toBe(0)
    expect(stdout.trim()).toBe('DSH_SSH_PROBE_CACHE:miss')
    expect(decodeIndexCacheCheck(stdout, input)).toEqual({ status: 'miss' })
  })

  it('operator reading arbitrary cache bytes gets only a fully matching fresh envelope accepted', () => {
    // Given a valid fresh envelope over a fixed input
    const input: RemoteIndexProbeInput = { dshHome: '/home/op/.dsh', dshBin: '/opt/dsh', pinnedProjects: [], maxSessionsPerProject: 60 }
    const validEntry = {
      version: INDEX_PROBE_CACHE_VERSION,
      inputKey: indexProbeCacheInputKey(input),
      roots: '11111',
      result: { ok: true, fingerprint: 'abc123', dshPath: '/opt/dsh', projects: [], ungroupedSessions: [] },
    }
    const freshEnvelope = 'DSH_SSH_PROBE_CACHE:fresh\n11111\n/opt/dsh\n' + JSON.stringify(validEntry)
    expect(decodeIndexCacheCheck(freshEnvelope, input)?.status).toBe('fresh')

    // When a login banner precedes the marker the fresh envelope is still accepted
    expect(decodeIndexCacheCheck('last login: yesterday\n' + freshEnvelope, input)?.status).toBe('fresh')

    // Then structural mismatches are rejected
    const rejections = [
      'DSH_SSH_PROBE_CACHE:fresh\n11111\n/opt/dsh\n' + JSON.stringify({ ...validEntry, version: 1 }),
      'DSH_SSH_PROBE_CACHE:fresh\n11111\n/opt/dsh\n' + JSON.stringify({ ...validEntry, version: INDEX_PROBE_CACHE_VERSION + 1 }),
      'DSH_SSH_PROBE_CACHE:fresh\n11111\n/opt/dsh\n' + JSON.stringify({ ...validEntry, inputKey: 'other' }),
      'DSH_SSH_PROBE_CACHE:fresh\n11111\n/opt/dsh\n' + JSON.stringify({ ...validEntry, roots: '11110' }),
      'DSH_SSH_PROBE_CACHE:fresh\n10111\n/opt/dsh\n' + JSON.stringify(validEntry),
      'DSH_SSH_PROBE_CACHE:fresh\n11111\n/opt/other-dsh\n' + JSON.stringify(validEntry),
      'DSH_SSH_PROBE_CACHE:fresh\n11111\n/opt/dsh\n' + JSON.stringify({ ...validEntry, result: { ...validEntry.result, unchanged: true } }),
      'DSH_SSH_PROBE_CACHE:fresh\n11111\n/opt/dsh\n' + JSON.stringify({ ...validEntry, result: { ...validEntry.result, ok: false } }),
      'DSH_SSH_PROBE_CACHE:fresh\n11111\n/opt/dsh\n{not json',
      'DSH_SSH_PROBE_CACHE:fresh\n11111\n/opt/dsh\n',
      'DSH_SSH_PROBE_CACHE:fresh\n',
      'DSH_SSH_PROBE_CACHE:unknown\n',
      'no marker here',
      '',
    ]
    for (const sample of rejections) expect(decodeIndexCacheCheck(sample, input)).toBeUndefined()

    // And arbitrary generated text never throws and only yields valid verdict forms
    const rng = createPrng(0x7ca11e)
    const pieces = ['DSH_SSH_PROBE_CACHE:', 'fresh', 'miss', 'stale', '11111', '\n', '{', '}', '"version":1', '"ok":true', '\u0000', '/opt/dsh', JSON.stringify(validEntry)]
    for (let run = 0; run < 300; run += 1) {
      let text = ''
      const parts = rng.int(0, 5)
      for (let i = 0; i < parts; i += 1) text += rng.pick(pieces)
      expect(() => decodeIndexCacheCheck(text, input)).not.toThrow()
      const verdict = decodeIndexCacheCheck(text, input)
      if (verdict !== undefined && verdict.status === 'fresh') {
        expect(verdict.payload.ok).toBe(true)
        expect(verdict.payload.dshPath).toBe('/opt/dsh')
      }
    }
  })
})
