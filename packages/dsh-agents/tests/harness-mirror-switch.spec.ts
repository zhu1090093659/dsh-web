import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HarnessSessionManager } from '../src/host/harness-session.ts'
import { FakeStdio } from './driver-fake-stdio.ts'
import type { HarnessAdapter } from '../src/host/harness-adapter.ts'
import type { HarnessDriver } from '../src/host/harness-driver.ts'
import { NATIVE_MIRROR_REGISTRY_FILE, NativeAgentMirror } from '../src/host/native-mirror.ts'
import { NativeLaunchCoordinator } from '../src/host/native-launch.ts'
import type { AgentsHostService } from '../src/host/service.ts'
import type { HarnessHostFace } from '../src/host/harness-service.ts'
import type { HarnessLiveSessionView, HarnessProfile, NativeLaunchTarget, TeamDefinition } from '../src/protocol.ts'
import { createAgentTargetStore, createMirrorBridge, installNativeMirrorPromptBridge } from '../src/client/native-mirror.ts'
import { fakeTransport } from './agents-fixtures.ts'

const NOW = 1_700_000_000_000
const roots: string[] = []
const mirrors: NativeAgentMirror[] = []

afterEach(() => {
  while (mirrors.length > 0) mirrors.pop()?.dispose()
  while (roots.length > 0) {
    const dir = roots.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mirror-switch-'))
  roots.push(dir)
  return dir
}

function profileOf(id: string, overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return { id, name: id.toUpperCase(), adapter: 'antigravity', enabled: true, transport: 'local', createdAt: NOW, updatedAt: NOW, ...overrides }
}

function liveViewOf(profile: HarnessProfile, id: string, baseCwd: string): HarnessLiveSessionView {
  return {
    id,
    profileId: profile.id,
    profileName: profile.name,
    adapter: profile.adapter,
    transport: profile.transport,
    cwd: baseCwd,
    status: 'idle',
    permissions: profile.permissions ?? 'auto',
    ...(profile.model === undefined ? {} : { model: profile.model }),
    ...(profile.reasoningEffort === undefined ? {} : { reasoningEffort: profile.reasoningEffort }),
    ...(profile.sessionMode === undefined ? {} : { sessionMode: profile.sessionMode }),
    createdAt: NOW,
    updatedAt: NOW,
    transcript: [],
    nextSeq: 1,
    canFollowUp: true,
  }
}

interface LogRow {
  id: string
  seq: number
  events: Array<{ type: string; seq: number; data: unknown }>
  append(type: string, data: unknown): unknown
  snapshotEvents(): readonly unknown[]
}

function makeLog(id: string): LogRow {
  const log: LogRow = {
    id,
    seq: 0,
    events: [],
    append(type: string, data: unknown) {
      const row = { type, seq: log.events.length, data }
      log.events.push(row)
      log.seq = log.events.length
      return row
    },
    snapshotEvents() { return log.events }
  }
  return log
}

class MirrorHarnessFake {
  readonly opens: Array<{ profileId: string; model?: string; baseCwd: string; cliId: string }> = []
  readonly closed: string[] = []
  readonly sent: Array<{ id: string; text: string }> = []
  readonly configureCalls: Array<{ id: string; patch: Record<string, unknown> }> = []
  readonly live = new Map<string, HarnessLiveSessionView>()
  private counter = 0

  openSession = async (profile: HarnessProfile, options?: { baseCwd?: string }): Promise<{ id: string }> => {
    this.counter += 1
    const id = 'cli-' + String(this.counter)
    const baseCwd = options?.baseCwd ?? '/default'
    this.live.set(id, liveViewOf(profile, id, baseCwd))
    this.opens.push({ profileId: profile.id, ...(profile.model === undefined ? {} : { model: profile.model }), baseCwd, cliId: id })
    return { id }
  }

  closeSession = async (id: string): Promise<void> => {
    this.closed.push(id)
    const view = this.live.get(id)
    if (view !== undefined) this.live.set(id, { ...view, status: 'closed', canFollowUp: false })
  }

  configureSession = async (id: string, patch: { model?: string; reasoningEffort?: string; sessionMode?: string }): Promise<HarnessLiveSessionView> => {
    const current = this.live.get(id)
    if (current === undefined) throw new Error('no session ' + id)
    this.configureCalls.push({ id, patch: { ...patch } })
    const next: HarnessLiveSessionView = {
      ...current,
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.reasoningEffort !== undefined ? { reasoningEffort: patch.reasoningEffort } : {}),
      ...(patch.sessionMode !== undefined ? { sessionMode: patch.sessionMode } : {}),
    }
    this.live.set(id, next)
    return next
  }

  setRunning(id: string, running: boolean): void {
    const current = this.live.get(id)
    if (current === undefined) return
    this.live.set(id, { ...current, status: running ? 'running' : 'idle', ...(running ? { activeTurn: { id: 1, startedAt: NOW } } : {}), canFollowUp: !running })
  }

  face(): HarnessHostFace {
    return {
      profiles: () => [],
      adapterInfos: () => [],
      get: () => undefined,
      save: (draft) => ({ ...draft, id: 'saved', enabled: true, transport: 'local', createdAt: NOW, updatedAt: NOW }),
      delete: () => undefined,
      probe: async () => '1.0.0',
      startRun: async () => { throw new Error('startRun not used') },
      sshHosts: () => undefined,
      toolNameFor: profile => 'subagent_' + profile.id,
      adapterLabel: () => 'Antigravity',
      onChange: () => () => undefined,
      supportsProtocol: () => true,
      openSession: this.openSession,
      runSessionTurn: async () => ({ ok: true, text: '' }),
      live: query => [...this.live.values()].filter(view => query === undefined || query.id === undefined || view.id === query.id),
      message: (id: string, text: string) => {
        this.sent.push({ id, text })
        const view = this.live.get(id) as HarnessLiveSessionView
        return { ...view, status: 'running' }
      },
      cancelSession: async (id: string) => {
        const view = this.live.get(id) as HarnessLiveSessionView
        return { ...view, status: 'idle' }
      },
      respondPermission: async (id: string) => this.live.get(id) as HarnessLiveSessionView,
      closeSession: this.closeSession,
      sessionSnapshot: (id: string) => this.live.has(id) ? { view: this.live.get(id) as HarnessLiveSessionView, openSeqs: [], entryTurns: new Map(), turnCounter: 0 } : undefined,
      onSessionChange: () => () => undefined,
      configureSession: this.configureSession,
      sessionRuntime: (id: string) => {
        const view = this.live.get(id)
        return {
          ...(view?.model === undefined ? {} : { model: view.model }),
          ...(view?.reasoningEffort === undefined ? {} : { reasoningEffort: view.reasoningEffort }),
          options: { models: [{ value: view?.model ?? 'm1', label: 'Model ' + String(view?.model ?? 'm1') }], efforts: ['low', 'high'], modes: [], agents: [], authMethods: [], cliProfiles: [] },
        }
      },
    }
  }
}

function makeMirror(harness: HarnessHostFace, dir: string): NativeAgentMirror {
  const logs = new Map<string, LogRow>()
  const store = {
    get: (id: string) => logs.get(id) as never,
    prepare: (data: { log: LogRow }) => data.log as never,
    enter: () => () => undefined,
    announce: () => undefined,
  }
  const dataService = {
    create: async (header: Record<string, unknown>) => {
      const log = makeLog(String(header.id))
      logs.set(log.id, log)
      return { log, flush: async () => undefined, close: async () => undefined }
    },
    open: async (id: string) => {
      const log = logs.get(id) ?? makeLog(id)
      logs.set(id, log)
      return { log, flush: async () => undefined, close: async () => undefined }
    },
  }
  const mirror = new NativeAgentMirror({
    harness,
    getService: name => name === 'sessionData' ? dataService : name === 'sessions' ? store : undefined,
    emit: () => undefined,
    dir,
    sweepMs: 0,
    syncDebounceMs: 0,
  })
  mirrors.push(mirror)
  return mirror
}

function makeServiceFake(teams: TeamDefinition[], dshRuns: string[], prepared: string[]): AgentsHostService {
  return {
    state: { teams, runs: [], host: { ownerPid: 1 } },
    run: async (request: { teamId: string; memberId: string }) => {
      const sid = 'dsh-new-' + String(dshRuns.length + 1)
      dshRuns.push(request.memberId)
      return { id: 'run-' + sid, teamId: request.teamId, memberId: request.memberId, sessionId: sid, createdAt: NOW, status: 'running' }
    },
    runSquad: async () => { throw new Error('runSquad not expected') },
    prepareSessionTarget: async (sessionId: string) => { prepared.push(sessionId) },
    resolveWorkspacePin: () => undefined,
    workspaceDirectory: () => undefined,
    harnessLookup: () => ({ profileById: () => undefined, enabledProfiles: () => [] }),
  } as unknown as AgentsHostService
}

describe('native mirror live rebind and configure', () => {
  it('operator restarts only the CLI backend on a different profile and keeps local session history', async () => {
    // Given an open mirror backed by profile p1
    const p1 = profileOf('p1', { model: 'm-one' })
    const p2 = profileOf('p2', { model: 'm-two' })
    const runtime = new MirrorHarnessFake()
    const dir = tempDir()
    const mirror = makeMirror(runtime.face(), dir)
    const opened = await mirror.open({ profile: p1, title: 'First', baseCwd: '/work' })
    const hs1 = runtime.opens[0]?.cliId as string
    // When rebinding to profile p2
    const rebound = await mirror.rebind({ localSessionId: opened.sessionId, profile: p2, title: 'Second', firstPromptPrefix: 'brief two' })
    // Then local session id survives, old CLI closed, and persisted record points at the new CLI
    expect(rebound.sessionId).toBe(opened.sessionId)
    expect(hs1).toBe('cli-1')
    expect(runtime.closed).toContain('cli-1')
    expect(runtime.opens.map(row => row.profileId)).toEqual(['p1', 'p2'])
    expect(mirror.status(opened.sessionId).profileId).toBe('p2')
    const registry = JSON.parse(readFileSync(join(dir, NATIVE_MIRROR_REGISTRY_FILE), 'utf8')) as { mirrors: Array<{ profile: { id: string }; cursorSeq: number; briefSent: boolean; firstPromptPrefix?: string; harnessSessionId: string }> }
    expect(registry.mirrors[0]?.profile.id).toBe('p2')
    expect(registry.mirrors[0]?.harnessSessionId).toBe('cli-2')
    expect(registry.mirrors[0]?.cursorSeq).toBe(0)
    expect(registry.mirrors[0]?.briefSent).toBe(false)
    expect(registry.mirrors[0]?.firstPromptPrefix).toBe('brief two')
  })

  it('operator applies a same-profile model change without restarting the CLI process', async () => {
    // Given a live mirror on p1
    const p1 = profileOf('p1', { model: 'm-one' })
    const runtime = new MirrorHarnessFake()
    const mirror = makeMirror(runtime.face(), tempDir())
    const opened = await mirror.open({ profile: p1, title: 'P1', baseCwd: '/work' })
    // When rebinding with a different model and effort on the same profile
    await mirror.rebind({ localSessionId: opened.sessionId, profile: { ...p1, model: 'm-two', reasoningEffort: 'high' } })
    // Then configureSession applied the pins and no new CLI was opened
    expect(runtime.opens).toHaveLength(1)
    expect(runtime.closed).toEqual([])
    expect(runtime.configureCalls).toEqual([{ id: 'cli-1', patch: { model: 'm-two', reasoningEffort: 'high' } }])
    expect(mirror.status(opened.sessionId).model).toBe('m-two')
    expect(mirror.status(opened.sessionId).reasoningEffort).toBe('high')
  })

  it('operator refuses mirror switch and configure while the backend turn is busy', async () => {
    // Given a mirror whose backend turn is running
    const p1 = profileOf('p1')
    const runtime = new MirrorHarnessFake()
    const mirror = makeMirror(runtime.face(), tempDir())
    const opened = await mirror.open({ profile: p1, title: 'P1', baseCwd: '/work' })
    runtime.setRunning('cli-1', true)
    mirror.syncNow()
    // When trying to switch profile or model
    await expect(mirror.rebind({ localSessionId: opened.sessionId, profile: profileOf('p2') })).rejects.toThrow('wait for the current harness turn')
    await expect(mirror.configure({ localSessionId: opened.sessionId, model: 'x' })).rejects.toThrow('wait for the current harness turn')
    // Then no CLI was closed or opened
    expect(runtime.opens).toHaveLength(1)
    expect(runtime.closed).toEqual([])
  })

  it('operator coordinator mirrorSwitch rebinds harness targets on the mirror and routes DSH targets to new sessions', async () => {
    // Given a mirror on p1 and a squad containing a DSH member and a p2 harness
    const p1 = profileOf('p1')
    const p2 = profileOf('p2', { name: 'Second Harness' })
    const team: TeamDefinition = { id: 't1', name: 'Squad', createdAt: NOW, updatedAt: NOW, members: [{ id: 'm-dsh', teamId: 't1', name: 'DshMember', createdAt: NOW, updatedAt: NOW }] }
    const profiles = [p1, p2]
    const baseFace = runtimeFace(profiles)
    const mirror = makeMirror(baseFace.face, tempDir())
    const opened = await mirror.open({ profile: p1, title: 'P1', baseCwd: '/work' })
    const dshRuns: string[] = []
    const prepared: string[] = []
    const coordinator = new NativeLaunchCoordinator({ service: makeServiceFake([team], dshRuns, prepared), harness: baseFace.face, mirror })

    // When switching the mirror to a different harness profile
    const switched = await coordinator.mirrorSwitch({ localSessionId: opened.sessionId, target: { kind: 'harness', harnessId: 'p2' } })
    // Then same local session id is returned and mirror now runs p2
    expect(switched).toEqual({ sessionId: opened.sessionId, mirror: true })
    expect(mirror.status(opened.sessionId).profileName).toBe('Second Harness')

    // When switching the mirror to a DSH member target
    const dshResult = await coordinator.mirrorSwitch({ localSessionId: opened.sessionId, target: { kind: 'member', teamId: 't1', memberId: 'm-dsh' } })
    // Then a fresh non-mirror DSH session id is returned and no prompt hit the mirror CLI
    expect(dshResult).toEqual({ sessionId: 'dsh-new-1', mirror: false })
    expect(dshRuns).toEqual(['m-dsh'])
    expect(baseFace.sent).toEqual([])
    expect(prepared).toEqual([])
  })

  it('operator launch with sessionId on an existing mirror rebinds instead of falling into stale CLI', async () => {
    // Given an existing mirror on p1
    const p1 = profileOf('p1')
    const p2 = profileOf('p2', { model: 'model-p2' })
    const runtime = new MirrorHarnessFake()
    const face = { ...runtime.face(), get: (id: string) => [p1, p2].find(item => item.id === id), profiles: () => [p1, p2] }
    const mirror = makeMirror(face, tempDir())
    const opened = await mirror.open({ profile: p1, title: 'P1', baseCwd: '/work' })
    const coordinator = new NativeLaunchCoordinator({ service: makeServiceFake([], [], []), harness: face, mirror })
    // When launching target p2 with sessionId and a first message on that mirror
    const result = await coordinator.launch({ target: { kind: 'harness', harnessId: 'p2' }, sessionId: opened.sessionId, firstMessage: 'hello p2' })
    // Then prompt was queued after rebinding onto the new p2 CLI session, not the old one
    expect(result).toEqual({ sessionId: opened.sessionId, mirror: true })
    expect(runtime.sent).toEqual([{ id: 'cli-2', text: 'hello p2' }])
    expect(mirror.status(opened.sessionId).profileId).toBe('p2')
  })
})

function runtimeFace(profiles: HarnessProfile[]): { face: HarnessHostFace; sent: Array<{ id: string; text: string }> } {
  const base = new MirrorHarnessFake()
  const face = { ...base.face(), get: (id: string) => profiles.find(p => p.id === id), profiles: () => profiles }
  return { face, sent: base.sent }
}

describe('restored mirror backend recovery', () => {
  it('operator reopens a non-live backend once when restoring mirror configure and status refresh', async () => {
    // Given a persisted mirror whose old CLI session id no longer exists in the new host runtime
    const p1 = profileOf('p1', { model: 'm-one' })
    const dir = tempDir()
    const runtime1 = new MirrorHarnessFake()
    const m1 = makeMirror(runtime1.face(), dir)
    const opened = await m1.open({ profile: p1, title: 'P1', baseCwd: '/work' })
    m1.dispose()
    const runtime2 = new MirrorHarnessFake()
    const mirror2 = makeMirror(runtime2.face(), dir)
    await mirror2.restore()
    // When concurrent status refresh and model configure run while backend session is absent
    const refreshed = mirror2.refreshStatus(opened.sessionId, true)
    const configured = mirror2.configure({ localSessionId: opened.sessionId, model: 'm-two' })
    const [statusAfterRefresh, viewAfterConfigure] = await Promise.all([refreshed, configured])
    // Then backend reopened exactly once and both operations targeted the new live CLI session
    expect(runtime2.opens).toHaveLength(1)
    expect(statusAfterRefresh.profileId).toBe('p1')
    expect(viewAfterConfigure.model).toBe('m-two')
    expect(mirror2.status(opened.sessionId).model).toBe('m-two')
  })
})

describe('client mirror prompt bridge target safety', () => {
  it('user prompt bridge with pending target on a mirror never sends prompt to the old mirror backend', async () => {
    // Given a mirror session that has a pending target bound in the target store
    const bridge = createMirrorBridge(['mirror-1'])
    const targets = createAgentTargetStore()
    targets.set('mirror-1', { target: { kind: 'harness', harnessId: 'p2' } as NativeLaunchTarget, label: 'P2' })
    const transport = fakeTransport({
      nativeLaunch: async () => ({ sessionId: 'mirror-1', mirror: true }),
      nativeMirrorPrompt: async () => ({ accepted: true }),
    })
    const originalCalls: string[] = []
    const remoteSession = {
      async prompt(request: { sessionId: string }) {
        originalCalls.push(request.sessionId)
        return { ok: true as const, value: { via: 'original' } }
      },
      async cancel(request: { sessionId: string }) {
        originalCalls.push('cancel:' + request.sessionId)
        return { ok: true as const, value: {} }
      },
    }
    const ctx = {
      inject(_deps: readonly string[], callback: (inner: unknown) => unknown) {
        const cleanup = callback({ get: (name: string) => name === 'remote.session' ? remoteSession : undefined })
        return { dispose() { if (typeof cleanup === 'function') (cleanup as () => void)() } }
      },
    }
    const dispose = installNativeMirrorPromptBridge(ctx as never, bridge, transport, undefined, targets)
    try {
      // When submitting a prompt while pending target exists
      const result = await (remoteSession.prompt as (req: unknown) => Promise<{ ok: boolean }>)({ sessionId: 'mirror-1', content: [{ type: 'text', text: 'switch first' }], requestId: 'req-1' })
      // Then nativeLaunch handled switch+send and neither direct mirror prompt nor original ran
      expect(result).toEqual({ ok: true, value: { accepted: true } })
      expect(transport.nativeLaunches).toEqual([{ target: { kind: 'harness', harnessId: 'p2' }, sessionId: 'mirror-1', firstMessage: 'switch first', requestId: 'req-1' }])
      expect(transport.nativeMirrorPrompts).toEqual([])
      expect(originalCalls).toEqual([])
      expect(targets.get('mirror-1')).toBe(undefined)
    } finally {
      dispose()
    }
  })

  it('operator coordinator mirrorDiscard closes the underlying CLI and drops the shell from the registry', async () => {
    // Given an open mirror with one live CLI session
    const p1 = profileOf('p1')
    const runtime = new MirrorHarnessFake()
    const mirror = makeMirror(runtime.face(), tempDir())
    const opened = await mirror.open({ profile: p1, title: 'P1', baseCwd: '/work' })
    const coordinator = new NativeLaunchCoordinator({ service: makeServiceFake([], [], []), harness: runtime.face(), mirror })

    // When discarding the mirror by its local session id, then discarding the same id again
    const first = await coordinator.mirrorDiscard({ localSessionId: opened.sessionId })
    const second = await coordinator.mirrorDiscard({ localSessionId: opened.sessionId })

    // Then the CLI closed exactly once, the shell left the registry, and the duplicate discard is a no-op
    expect(first).toEqual({ ok: true })
    expect(second).toEqual({ ok: true })
    expect(runtime.closed).toEqual(['cli-1'])
    expect(mirror.ids()).toEqual([])
  })

  it('user prompt bridge navigates to a new DSH session when a mirror-bound switch returns non-mirror session', async () => {
    // Given a mirror session whose pending target resolves to a new DSH session
    const bridge = createMirrorBridge(['mirror-9'])
    const targets = createAgentTargetStore()
    targets.set('mirror-9', { target: { kind: 'member', teamId: 't1', memberId: 'm1' }, label: 'DSH member' })
    const transport = fakeTransport({ nativeLaunch: async () => ({ sessionId: 'dsh-fresh-1', mirror: false }) })
    const originalCalls: string[] = []
    const navigations: string[] = []
    const remoteSession = {
      async prompt(request: { sessionId: string }) {
        originalCalls.push(request.sessionId)
        return { ok: true as const, value: {} }
      },
      async cancel() { return { ok: true as const, value: {} } },
    }
    const ctx = {
      inject(_deps: readonly string[], callback: (inner: unknown) => unknown) {
        const cleanup = callback({ get: (name: string) => name === 'remote.session' ? remoteSession : undefined })
        return { dispose() { if (typeof cleanup === 'function') (cleanup as () => void)() } }
      },
    }
    const dispose = installNativeMirrorPromptBridge(ctx as never, bridge, transport, undefined, targets, () => id => { navigations.push(id) })
    try {
      // When submitting the prompt with the pending DSH target bound
      const result = await (remoteSession.prompt as (req: unknown) => Promise<{ ok: boolean }>)({ sessionId: 'mirror-9', content: [{ type: 'text', text: 'run on dsh' }] })
      // Then UI navigated to the new DSH session and old remote prompt was not called
      expect(result.ok).toBe(true)
      expect(navigations).toEqual(['dsh-fresh-1'])
      expect(originalCalls).toEqual([])
    } finally {
      dispose()
    }
  })
})

describe('mirror prompt delivery during live configure', () => {
  it('operator retains mirror prompts submitted via prompt/message during configure and delivers them once after configure settles', async () => {
    // Given a real HarnessSessionManager with deferred configure wired into a NativeAgentMirror
    let releaseConfigure: (() => void) | undefined
    let configureEntered = false
    const promptTexts: string[] = []
    let notifyFirstPrompt: ((text: string) => void) | undefined
    const firstPrompt = new Promise<string>((resolve) => { notifyFirstPrompt = resolve })
    const stubDriver: HarnessDriver = {
      kind: 'acp',
      sessionId: 'native-session',
      start: async () => undefined,
      prompt: async (text) => {
        promptTexts.push(text)
        notifyFirstPrompt?.(text)
        return { ok: true, text: 'done', sessionId: 'native-session' }
      },
      cancel: async () => undefined,
      close: async () => undefined,
      respondPermission: () => undefined,
      configure: async (patch) => {
        configureEntered = true
        await new Promise<void>((resolve) => { releaseConfigure = resolve })
        return { model: patch.model, options: { models: [], efforts: [], modes: [], agents: [], authMethods: [], cliProfiles: [] } }
      },
    }
    const manager = new HarnessSessionManager({
      transport: { open: async () => ({ cwd: '/work', stdio: new FakeStdio() }) },
      driverFactory: () => stubDriver,
    })
    const adapter: HarnessAdapter = {
      id: 'antigravity', label: 'Antigravity', description: '', defaultCommand: 'agy',
      invocation: () => ({ argv: ['agy'] }),
      interpret: () => ({ ok: true, text: '' }),
      protocol: { kind: 'acp', launch: () => ({ argv: ['agy', 'acp'] }) },
    }
    const baseFace = new MirrorHarnessFake().face()
    const face: HarnessHostFace = {
      ...baseFace,
      openSession: async (profile, opts) => {
        const handle = await manager.start(profile, adapter, opts?.baseCwd === undefined ? {} : { baseCwd: opts.baseCwd })
        return { id: handle.id }
      },
      closeSession: async id => { await manager.close(id) },
      message: (id, text) => manager.send(id, text),
      sessionSnapshot: id => manager.sessionSnapshot(id),
      onSessionChange: listener => manager.onSessionChange(listener),
      configureSession: (id, patch) => manager.configure(id, patch),
    }
    const mirror = makeMirror(face, tempDir())
    try {
      const p = profileOf('race-prof')
      const opened = await mirror.open({ profile: p, title: 'P', baseCwd: '/work' })
      for (let i = 0; i < 5; i++) await Promise.resolve()
      const configurePromise = mirror.configure({ localSessionId: opened.sessionId, model: 'm-two' })
      for (let i = 0; i < 10; i++) await Promise.resolve()
      expect(configureEntered).toBe(true)
      // When mirror.prompt submits a message during the in-flight configure
      const ack = await mirror.prompt({ localSessionId: opened.sessionId, text: 'deliver after configure' })
      for (let i = 0; i < 10; i++) await Promise.resolve()
      // Then prompt is acknowledged and stays queued instead of being dropped or sent early
      expect(ack.accepted).toBe(true)
      expect(promptTexts).toEqual([])
      // When configure settles and notifies session change listeners
      releaseConfigure?.()
      await configurePromise
      const delivered = await firstPrompt
      for (let i = 0; i < 10; i++) await Promise.resolve()
      // Then queued message is delivered to the CLI exactly once
      expect(delivered).toContain('deliver after configure')
      expect(promptTexts.filter(text => text.includes('deliver after configure'))).toHaveLength(1)
    } finally {
      manager.dispose()
    }
  })
})
