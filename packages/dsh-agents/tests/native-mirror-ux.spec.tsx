// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Workspace } from '@deepseek-ai/dsh-workspace/types'
import { AgentsHostService } from '../src/host/service.ts'
import type { MemberRunGateway } from '../src/host/run-gateway.ts'
import type { WorkspaceRegistryFace } from '../src/host/run-gateway.ts'
import { NativeAgentMirror, type NativeMirrorData, type NativeMirrorSession, type NativeMirrorSessionDataService, type NativeMirrorSessionStore } from '../src/host/native-mirror.ts'
import type { HarnessHostFace } from '../src/host/harness-service.ts'
import type { NativeLaunchCoordinator } from '../src/host/native-launch.ts'
import { NativeLaunchCoordinator as Coordinator } from '../src/host/native-launch.ts'
import {
  createMirrorBridge,
  ensureMirrorDisplaySession,
  installMirrorBridgeSync,
  installMirrorDisplayBridge,
  installNativeMirrorPromptBridge,
  retireMirrorSubmissions,
} from '../src/client/native-mirror.ts'
import type { AgentsTransport } from '../src/client/host-api.ts'
import { MirrorPermissionController } from '../src/client/mirror-permission.tsx'
import { AgentModelMenuPane } from '../src/client/model-menu.tsx'
import { createMentionStateCache } from '../src/client/agent-mention.ts'
import { createSessionFaces } from '../src/client/session-faces.ts'
import type { HarnessLiveSessionView, HarnessProfile, HarnessTranscriptEntry } from '../src/protocol.ts'
import { fakeTransport, harnessOf, memberOf, stateOf } from './agents-fixtures.ts'
import { click, flush, mount, unmountAll } from './render.tsx'

const NOW = 1_700_000_000_000
const roots: string[] = []
const services: AgentsHostService[] = []
const mirrors: NativeAgentMirror[] = []

afterEach(() => {
  vi.useRealTimers()
  unmountAll()
  while (mirrors.length > 0) mirrors.pop()?.dispose()
  while (services.length > 0) services.pop()?.dispose()
  while (roots.length > 0) {
    const dir = roots.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-mirror-ux-'))
  roots.push(dir)
  return dir
}

function profileOf(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return {
    id: 'claude',
    name: 'Claude',
    adapter: 'claude-code',
    enabled: true,
    transport: 'local',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

interface StoredEvent { type: string; seq: number; data: unknown; surfaceOp?: unknown }

class FakeLog implements NativeMirrorSession {
  readonly id: string
  readonly events: StoredEvent[] = []
  throwOnAppendType?: string
  constructor(id: string) { this.id = id }
  get seq(): number { return this.events.length }
  append(type: string, data: unknown, opts?: unknown): unknown {
    if (type === this.throwOnAppendType) throw new Error('append failed for ' + type)
    const extra = typeof opts === 'object' && opts !== null ? opts as Record<string, unknown> : {}
    const event: StoredEvent = { type, seq: this.events.length, data, ...extra }
    this.events.push(event)
    return event
  }
  ofType(type: string): StoredEvent[] { return this.events.filter(event => event.type === type) }
}

interface FakeDataHandle extends NativeMirrorData { readonly log: FakeLog }

class FakeDataService implements NativeMirrorSessionDataService {
  readonly logs = new Map<string, FakeLog>()
  private wrap(log: FakeLog): FakeDataHandle {
    return { log, flush: async () => undefined, close: async () => undefined }
  }
  async create(header: Record<string, unknown>): Promise<NativeMirrorData> {
    const log = new FakeLog(String(header.id))
    this.logs.set(log.id, log)
    return this.wrap(log)
  }
  async open(id: string): Promise<NativeMirrorData> {
    const log = this.logs.get(id)
    if (log === undefined) throw new Error('no stored log ' + id)
    return this.wrap(log)
  }
}

class FakeStore implements NativeMirrorSessionStore {
  prepare(data: NativeMirrorData): NativeMirrorSession { return (data as FakeDataHandle).log }
  enter(_session: NativeMirrorSession): () => void { return () => {} }
  announce(_session: NativeMirrorSession): void {}
}

class FakeHarnessRuntime {
  readonly sent: string[] = []
  private counter = 0
  private readonly seq = new Map<string, number>()
  private readonly turn = new Map<string, number>()
  private readonly transcript = new Map<string, HarnessTranscriptEntry[]>()
  private readonly activeTurn = new Map<string, { id: number; startedAt: number } | undefined>()
  private readonly listeners = new Set<(sessionId: string) => void>()
  private readonly profile = profileOf()

  face(): HarnessHostFace {
    return {
      profiles: () => [this.profile],
      get: (id: string) => id === this.profile.id ? this.profile : undefined,
      adapterInfos: () => [],
      adapterLabel: () => 'Claude Code',
      toolNameFor: () => 'subagent_claude',
      onChange: () => () => {},
      onSessionChange: (listener: (sessionId: string) => void) => {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
      },
      sshHosts: () => [],
      startRun: async () => { throw new Error('unused') },
      probe: async () => '',
      save: () => { throw new Error('unused') },
      delete: () => undefined,
      openSession: async () => {
        this.counter += 1
        const id = 'hs-' + String(this.counter)
        this.seq.set(id, 1)
        this.turn.set(id, 0)
        this.transcript.set(id, [])
        this.activeTurn.set(id, undefined)
        return { id }
      },
      message: (id: string, text: string) => {
        this.sent.push(text)
        const turnId = (this.turn.get(id) ?? 0) + 1
        this.turn.set(id, turnId)
        this.activeTurn.set(id, { id: turnId, startedAt: NOW })
        this.push(id, 'user', text)
        this.notify(id)
        return this.viewOf(id)
      },
      cancelSession: async (id: string) => {
        this.activeTurn.set(id, undefined)
        this.notify(id)
        return this.viewOf(id)
      },
      sessionSnapshot: (id: string) => ({
        view: this.viewOf(id),
        openSeqs: [],
        entryTurns: new Map<number, number>(),
        turnCounter: this.turn.get(id) ?? 0,
      }),
    } as unknown as HarnessHostFace
  }

  completeTurn(id: string, reply: string): void {
    this.push(id, 'assistant', reply)
    this.activeTurn.set(id, undefined)
    this.notify(id)
  }

  private push(id: string, kind: HarnessTranscriptEntry['kind'], text: string): void {
    const seq = this.seq.get(id) ?? 1
    this.seq.set(id, seq + 1)
    this.transcript.get(id)?.push({ seq, kind, text, createdAt: NOW + seq })
  }

  private notify(id: string): void {
    for (const listener of [...this.listeners]) listener(id)
  }

  private viewOf(id: string): HarnessLiveSessionView {
    const activeTurn = this.activeTurn.get(id)
    return {
      id,
      profileId: this.profile.id,
      profileName: this.profile.name,
      adapter: this.profile.adapter,
      transport: 'local',
      cwd: '/work',
      status: activeTurn === undefined ? 'idle' : 'running',
      permissions: 'auto',
      createdAt: NOW,
      updatedAt: NOW,
      transcript: this.transcript.get(id) ?? [],
      nextSeq: this.seq.get(id) ?? 1,
      canFollowUp: activeTurn === undefined,
      ...(activeTurn === undefined ? {} : { activeTurn }),
    }
  }
}

function makeMirror(emit: (event: string, ...args: unknown[]) => void, warns: string[]): { mirror: NativeAgentMirror; harness: FakeHarnessRuntime; data: FakeDataService } {
  const harness = new FakeHarnessRuntime()
  const data = new FakeDataService()
  const store = new FakeStore()
  const mirror = new NativeAgentMirror({
    harness: harness.face(),
    getService: name => name === 'sessionData' ? data : store,
    emit,
    dir: tempDir(),
    sweepMs: 0,
    warn: (message) => { warns.push(message) },
  })
  mirrors.push(mirror)
  return { mirror, harness, data }
}

interface FakeRow { blank: boolean; running: boolean }

function fakeSessionsManager(initial: Record<string, FakeRow>) {
  const rows: Record<string, FakeRow> = structuredClone(initial)
  const listeners = new Set<() => void>()
  const calls: Array<[string, boolean]> = []
  const notify = (): void => { for (const listener of [...listeners]) listener() }
  const sessions = {
    list: {
      getSnapshot: () => ({ byId: rows }),
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    handleSessionStatus: (sessionId: string, running: boolean) => {
      calls.push([sessionId, running])
      const row = rows[sessionId]
      if (row === undefined) return
      rows[sessionId] = { blank: running ? false : row.blank, running }
      notify()
    },
  }
  return { sessions, rows, calls, listenerCount: () => listeners.size }
}

describe('native mirror launch UX regressions', () => {
  it('operator prompting a mirror whose event bus throws still accepts the prompt and never throws from sync timers', async () => {
    // Given a mirror whose status and stream event emitter throws the strict-inject error
    vi.useFakeTimers()
    const warns: string[] = []
    const { mirror, harness, data } = makeMirror(() => { throw new Error('cannot get property "root" without inject') }, warns)
    const { sessionId } = await mirror.open({ profile: profileOf(), title: 'Claude', baseCwd: '/work' })
    // When a user prompt is delivered and the running and completion sync timers fire
    const accepted = await mirror.prompt({ localSessionId: sessionId, text: '只回复四个字：一切正常', requestId: 'req-ux-1' })
    harness.completeTurn('hs-1', '一切正常')
    expect(() => { vi.advanceTimersByTime(500); mirror.syncNow() }).not.toThrow()
    const log = data.logs.get(sessionId)!
    // Then prompt resolves accepted, durable user and assistant bubbles and turn end exist, and failures were warned
    expect(accepted).toEqual({ accepted: true })
    expect(harness.sent).toEqual(['只回复四个字：一切正常'])
    expect(log.ofType('user/message')[0]?.data).toMatchObject({
      content: [{ type: 'text', text: '只回复四个字：一切正常' }],
      source: { kind: 'user', rpcId: 'req-ux-1' },
    })
    expect(log.ofType('assistant/message')).toHaveLength(1)
    expect(log.ofType('turn/end').at(-1)?.data).toMatchObject({ reason: { kind: 'completed' } })
    expect(mirror.status(sessionId).running).toBe(false)
    expect(warns.length).toBeGreaterThan(0)
  })

  it('operator running mirror sweep sync with a failing session append gets contained warnings instead of an uncaught throw', async () => {
    // Given an open mirror whose log rejects the next turn/start append
    const warns: string[] = []
    const { mirror, harness, data } = makeMirror(() => undefined, warns)
    const { sessionId } = await mirror.open({ profile: profileOf(), title: 'Claude', baseCwd: '/work' })
    const log = data.logs.get(sessionId)!
    log.throwOnAppendType = 'turn/start'
    await mirror.prompt({ localSessionId: sessionId, text: '触发同步' }).catch(() => undefined)
    // When the periodic sweep runs over the failing record
    harness.completeTurn('hs-1', '迟到的回复')
    expect(() => { mirror.syncNow() }).not.toThrow()
    // Then the sweep contains the failure in warnings without crashing the caller
    expect(warns).toContain('dsh-agents native mirror sync failed')
    log.throwOnAppendType = undefined
  })

  it('user opening a mirror session gets display engagement without running=true and non-mirror blank sessions stay untouched', () => {
    // Given a session list holding one blank mirror, one blank DSH draft and one running mirror
    const manager = fakeSessionsManager({
      'mirror-1': { blank: true, running: false },
      'plain-draft': { blank: true, running: false },
      'mirror-running': { blank: false, running: true },
    })
    const bridge = createMirrorBridge(['mirror-1', 'mirror-running'])
    const inner = { get: (name: string) => name === 'sessions' ? manager.sessions : undefined, effect: (fn: () => () => void) => fn() }
    const ctx = { inject: (_deps: readonly string[], cb: (scope: unknown) => (() => void) | void) => ({ dispose: cb(inner) ?? (() => {}) }) }
    // When the display bridge installs and then adds a second blank mirror row
    const dispose = installMirrorDisplayBridge(ctx as never, bridge)
    manager.rows['mirror-2'] = { blank: true, running: false }
    bridge.add('mirror-2')
    // Then mirror rows are non-blank and idle while the plain DSH draft stays blank
    expect(manager.rows['mirror-1']).toEqual({ blank: false, running: false })
    expect(manager.rows['mirror-2']).toEqual({ blank: false, running: false })
    expect(manager.rows['plain-draft']).toEqual({ blank: true, running: false })
    expect(manager.rows['mirror-running']).toEqual({ blank: false, running: true })
    // When the bridge disposes, later mirror additions are no longer engaged by it
    dispose()
    manager.rows['mirror-3'] = { blank: true, running: false }
    bridge.add('mirror-3')
    expect(manager.rows['mirror-3']).toEqual({ blank: true, running: false })
    expect(manager.listenerCount()).toBe(0)
  })

  it('user calling ensureMirrorDisplaySession on already-engaged or unlisted rows performs no status writes', () => {
    // Given a manager with an engaged row and one unlisted mirror id
    const manager = fakeSessionsManager({ 'engaged': { blank: false, running: false } })
    // When ensureMirrorDisplaySession runs on both ids
    const first = ensureMirrorDisplaySession(manager.sessions, 'engaged')
    const second = ensureMirrorDisplaySession(manager.sessions, 'missing')
    // Then neither returns true nor records handleSessionStatus calls
    expect(first).toBe(false)
    expect(second).toBe(false)
    expect(manager.calls).toEqual([])
  })

  it('user launching from the model menu retries session opening after a list refresh when the summary has not arrived yet', async () => {
    // Given a launch result whose mirror id is not yet in the client session summaries on first open
    const state = { ...stateOf([]), harnesses: [harnessOf({ id: 'claude', name: 'Claude', adapter: 'claude-code', enabled: true })] }
    const transport = fakeTransport({
      state: async () => state,
      nativeLaunch: async () => ({ sessionId: 'mirror-race-1', mirror: true }),
    })
    const events: string[] = []
    const faces = createSessionFaces()
    faces.offerOpener((sessionId) => {
      events.push('open:' + sessionId)
      if (events.filter(entry => entry.startsWith('open:')).length === 1) throw new Error('sessions.retain: unknown session ' + sessionId)
    })
    const bridge = createMirrorBridge()
    const view = mount(
      <AgentModelMenuPane
        sessionId="source-session"
        transport={transport}
        faces={faces}
        cache={createMentionStateCache()}
        bridge={bridge}
        dismiss={() => { events.push('dismiss') }}
        ensureSessionListed={async (sessionId) => { events.push('listed:' + sessionId) }}
        getCwd={() => '/repos/current'}
      />,
    )
    await flush()
    const row = view.container.querySelector('button[data-target-key="harness:claude"]') as HTMLButtonElement
    // When the user clicks the Claude row
    click(row)
    await flush()
    await flush()
    // Then open retries after ensureSessionListed, dismisses only once open succeeded, and keeps bridge binding
    expect(events).toEqual(['listed:mirror-race-1', 'open:mirror-race-1', 'listed:mirror-race-1', 'open:mirror-race-1', 'dismiss'])
    expect(view.container.querySelector('[role="alert"]')).toBeNull()
    expect(bridge.isMirrorSessionId('mirror-race-1')).toBe(true)
  })

  it('user launching a DSH squad member or Lead with a workspace cwd creates a workspace-attached DSH session', async () => {
    // Given workspaces owning /repos/current and a squad with a DSH member and no workspace pin
    const creates: Array<{ workspaceId?: string; cwd?: string }> = []
    let seq = 0
    const gateway: MemberRunGateway = {
      listPresets: async () => [{ id: 'standard' }],
      createSession: async (input) => { creates.push(input); seq += 1; return { sessionId: 'dsh-native-' + String(seq) } },
      renameSession: async () => undefined,
      applyPermission: async () => undefined,
      selectModel: async () => undefined,
      prompt: async () => undefined,
    }
    const workspaces: WorkspaceRegistryFace = {
      list: () => [{ id: 'ws-current', title: 'Current repo', path: '/repos/current' } as unknown as Workspace],
    }
    const service = new AgentsHostService({ dir: tempDir(), gateway, workspaces: () => workspaces })
    services.push(service)
    const team = service.saveTeam({ name: '本地验证小队', leadPreset: 'standard' })
    const withMember = service.saveMember(team.id, memberOf({ id: undefined, teamId: team.id, name: 'Magpie助手', model: 'magpie/model-a' }))
    const memberId = withMember.members[0]!.id
    const fakeMirror = { open: async () => ({ sessionId: 'mirror-unused' }), prompt: async () => ({ accepted: true as const }) }
    const coordinator: NativeLaunchCoordinator = new Coordinator({ service, mirror: fakeMirror as never })
    // When launching the DSH member and the DSH squad Lead with a cwd inside ws-current and an unmatched cwd
    const memberResult = await coordinator.launch({ target: { kind: 'member', teamId: team.id, memberId }, cwd: '/repos/current' })
    const leadResult = await coordinator.launch({ target: { kind: 'squad', teamId: team.id }, cwd: '/repos/current' })
    const ungroupedResult = await coordinator.launch({ target: { kind: 'member', teamId: team.id, memberId }, cwd: '/outside/loose' })
    // Then workspace-matched launches attach by workspaceId and unmatched cwd stays a cwd create
    expect(memberResult).toEqual({ sessionId: 'dsh-native-1', mirror: false })
    expect(leadResult).toEqual({ sessionId: 'dsh-native-2', mirror: false })
    expect(ungroupedResult).toEqual({ sessionId: 'dsh-native-3', mirror: false })
    expect(creates).toEqual([
      { workspaceId: 'ws-current', agentPreset: 'standard' },
      { workspaceId: 'ws-current', agentPreset: 'standard' },
      { cwd: '/outside/loose', agentPreset: 'standard' },
    ])
  })

  it('user cross-tab mirror prompt recovers from initial ids fetch failure and never falls back to remote.session prompt', async () => {
    // Given a bridge with an initially failing ids fetcher and a mirror id created in another browser tab
    let fetchCalls = 0
    const transport = fakeTransport({
      nativeMirrorIds: async () => {
        fetchCalls += 1
        if (fetchCalls === 1) throw new Error('ids fetch offline')
        return { sessionIds: ['cross-tab-m'] }
      },
    })
    const originalCalls: string[] = []
    const remoteSession = {
      async prompt(request: { sessionId: string }) {
        originalCalls.push(request.sessionId)
        return { ok: true as const, value: { via: 'original' } }
      },
    }
    const bridge = createMirrorBridge()
    const ctx = {
      inject(_deps: readonly string[], callback: (inner: unknown) => unknown) {
        const cleanup = callback({ get: (name: string) => name === 'remote.session' ? remoteSession : undefined })
        return { dispose() { if (typeof cleanup === 'function') (cleanup as () => void)() } }
      },
    }
    const dispose = installNativeMirrorPromptBridge(ctx as never, bridge, transport)
    const send = () => (remoteSession.prompt as (req: unknown) => Promise<{ ok: boolean; value?: { via?: string } }>)({
      sessionId: 'cross-tab-m', content: [{ type: 'text', text: '来自另一个标签页' }], requestId: 'req-cross-1',
    })
    // When the first prompt triggers a refresh that fails and a second prompt retries
    const first = await send()
    const second = await send()
    // Then failed refresh refuses original fallback, and retry routes to nativeMirrorPrompt without touching original
    expect(first.ok).toBe(false)
    expect(second.ok).toBe(true)
    expect(originalCalls).toEqual([])
    expect(transport.nativeMirrorPrompts).toEqual([{ localSessionId: 'cross-tab-m', text: '来自另一个标签页', requestId: 'req-cross-1' }])
    expect(bridge.isMirrorSessionId('cross-tab-m')).toBe(true)
    expect(fetchCalls).toBe(2)
    dispose()
  })

  it('user bridge refresh deduplicates concurrent requests and confirmed non-mirror prompts make no repeated ids calls', async () => {
    // Given an ids fetcher with a gated first request and remote.session originals
    const gate = Promise.withResolvers<void>()
    let fetchCalls = 0
    const transport = fakeTransport({
      nativeMirrorIds: async () => {
        fetchCalls += 1
        if (fetchCalls === 1) await gate.promise
        return { sessionIds: [] }
      },
    })
    const originalCalls: string[] = []
    const remoteSession = {
      async prompt(request: { sessionId: string }) {
        originalCalls.push('prompt:' + request.sessionId)
        return { ok: true as const, value: { via: 'original' } }
      },
      async cancel(request: { sessionId: string }) {
        originalCalls.push('cancel:' + request.sessionId)
        return { ok: true as const, value: { via: 'original' } }
      },
    }
    const bridge = createMirrorBridge()
    bridge.setIdsSource(() => transport.nativeMirrorIds())
    // When two refreshes run concurrently before first resolves
    const p1 = bridge.refresh()
    const p2 = bridge.refresh()
    const duringInflight = fetchCalls
    gate.resolve()
    const both = await Promise.all([p1, p2])
    // Then only one ids HTTP request ran and both callers succeeded
    expect(duringInflight).toBe(1)
    expect(both).toEqual([true, true])
    // When an unlisted non-mirror session prompts and cancels after first confirmation
    const ctx = {
      inject(_deps: readonly string[], callback: (inner: unknown) => unknown) {
        const cleanup = callback({ get: (name: string) => name === 'remote.session' ? remoteSession : undefined })
        return { dispose() { if (typeof cleanup === 'function') (cleanup as () => void)() } }
      },
    }
    const dispose = installNativeMirrorPromptBridge(ctx as never, bridge, transport)
    const req = { sessionId: 'plain-a', content: [{ type: 'text', text: 'hi' }] }
    const a1 = await (remoteSession.prompt as unknown as (r: unknown) => Promise<{ ok: boolean; value?: { via?: string } }>)(req)
    await (remoteSession.prompt as unknown as (r: unknown) => Promise<unknown>)(req)
    await (remoteSession.cancel as unknown as (r: unknown) => Promise<unknown>)({ sessionId: 'plain-a' })
    // Then all delegate to original and nonMirrorIds cache prevents further ids HTTP fetches
    expect(a1.value?.via).toBe('original')
    expect(fetchCalls).toBe(2)
    expect(originalCalls).toEqual(['prompt:plain-a', 'prompt:plain-a', 'cancel:plain-a'])
    expect(bridge.isKnownNonMirror('plain-a')).toBe(true)
    dispose()
  })

  it('user bridge sync refreshes on genuinely unknown new listed session ids and focus while skipping known non-mirrors', async () => {
    // Given fake timers, a listed session snapshot store and a mutable host mirror id list
    vi.useFakeTimers()
    const byId: Record<string, { id: string }> = {}
    const listeners = new Set<() => void>()
    const fakeSessions = {
      list: {
        getSnapshot: () => ({ byId }),
        subscribe: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb) } },
      },
    }
    const hostIds: string[] = []
    let fetchCalls = 0
    const transport = {
      nativeMirrorIds: async () => { fetchCalls += 1; return { sessionIds: hostIds.slice() } },
    } as Pick<AgentsTransport, 'nativeMirrorIds'>
    const bridge = createMirrorBridge()
    const ctx = { get: (name: string) => name === 'sessions' ? fakeSessions : undefined }
    const dispose = installMirrorBridgeSync(ctx as never, bridge, transport, 100)
    await vi.advanceTimersByTimeAsync(0)
    // When a new unknown listed session id appears and host also reports it as a mirror
    byId['m-later'] = { id: 'm-later' }
    byId['plain-d'] = { id: 'plain-d' }
    hostIds.push('m-later')
    for (const cb of [...listeners]) cb()
    await vi.advanceTimersByTimeAsync(150)
    // Then a debounced refresh discovered the cross-tab mirror id and confirmed plain-d non-mirror
    expect(fetchCalls).toBe(2)
    expect(bridge.isMirrorSessionId('m-later')).toBe(true)
    expect(bridge.isKnownNonMirror('plain-d')).toBe(true)
    // When list re-emits unchanged ids, no extra ids fetch happens; focus triggers a debounced refresh
    for (const cb of [...listeners]) cb()
    await vi.advanceTimersByTimeAsync(200)
    const afterUnchangedList = fetchCalls
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(150)
    expect(afterUnchangedList).toBe(2)
    expect(fetchCalls).toBe(3)
    // When disposed, later focus events do not trigger fetches
    dispose()
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(300)
    expect(fetchCalls).toBe(3)
  })

  it('user display bridge subscribers automatically pick up mirror ids learned by a later refresh', async () => {
    // Given a display bridge with a blank row not yet in the mirror bridge
    const manager = fakeSessionsManager({ 'late-mirror': { blank: true, running: false } })
    const bridge = createMirrorBridge()
    bridge.setIdsSource(async () => ({ sessionIds: ['late-mirror'] }))
    let notices = 0
    bridge.subscribe(() => { notices += 1 })
    const inner = { get: (name: string) => name === 'sessions' ? manager.sessions : undefined, effect: (fn: () => () => void) => fn() }
    const ctx = { inject: (_deps: readonly string[], cb: (scope: unknown) => (() => void) | void) => ({ dispose: cb(inner) ?? (() => {}) }) }
    const disposeDisplay = installMirrorDisplayBridge(ctx as never, bridge)
    // When refresh discovers the cross-tab mirror id
    await bridge.refresh()
    // Then bridge subscribers were notified and display bridge engaged the row
    expect(manager.rows['late-mirror']).toEqual({ blank: false, running: false })
    expect(notices).toBeGreaterThan(0)
    disposeDisplay()
  })

  it('user mirror cancel with droppedRequestIds retires queued optimistic submissions while non-mirror cancel stays untouched', async () => {
    // Given a session service exposing Session instances via binding(id).session
    const retired: string[] = []
    const sessions = {
      binding: (id: string) => ({
        session: { retireFailedSubmission: (requestId: string) => { retired.push(id + ':' + requestId) } },
      }),
    }
    const transport: AgentsTransport = {
      ...fakeTransport({}),
      nativeMirrorCancel: async (request: { localSessionId: string }) => ({
        accepted: true as const,
        ...(request.localSessionId === 'm-c' ? { droppedRequestIds: ['req-d1', 'req-d2'] } : {}),
      }),
    }
    const originalCancels: string[] = []
    const remoteSession = {
      async prompt() { return { ok: true as const, value: {} } },
      async cancel(request: { sessionId: string }) {
        originalCancels.push(request.sessionId)
        return { ok: true as const, value: { via: 'original' } }
      },
    }
    const bridge = createMirrorBridge(['m-c'])
    const ctx = {
      inject(_deps: readonly string[], callback: (inner: unknown) => unknown) {
        const cleanup = callback({ get: (name: string) => name === 'remote.session' ? remoteSession : undefined })
        return { dispose() { if (typeof cleanup === 'function') (cleanup as () => void)() } }
      },
    }
    const dispose = installNativeMirrorPromptBridge(ctx as never, bridge, transport, () => sessions)
    const cancelViaRemote = (sessionId: string) => (remoteSession.cancel as unknown as (r: unknown) => Promise<unknown>)({ sessionId })
    // When cancelling the mirror and then an unknown non-mirror session
    await cancelViaRemote('m-c')
    await cancelViaRemote('plain-c')
    // Then dropped ids retired only on the mirror session and non-mirror delegated to original untouched
    expect(retired).toEqual(['m-c:req-d1', 'm-c:req-d2'])
    expect(originalCancels).toEqual(['plain-c'])
    expect(retireMirrorSubmissions(undefined, 'm-c', ['x'])).toBe(0)
    expect(retireMirrorSubmissions({}, 'm-c', ['x'])).toBe(0)
    dispose()
  })

  it('operator mirror permission controller restores mismatched running status and no-ops when matching or non-mirror', async () => {
    // Given a mirror status poller and a client session list whose running state is stale after reload
    const manager = fakeSessionsManager({
      'm-run': { blank: false, running: false },
      'plain-run': { blank: false, running: false },
    })
    const bridge = createMirrorBridge(['m-run'])
    let hostRunning = true
    const transport = fakeTransport({
      nativeMirrorStatus: async () => ({
        localSessionId: 'm-run',
        title: 'Claude',
        profileName: 'Claude',
        status: hostRunning ? 'running' : 'idle',
        running: hostRunning,
      }),
    })
    const controller = new MirrorPermissionController({
      transport,
      bridge,
      getPublisher: () => undefined,
      pollMs: 0,
      getSessions: () => manager.sessions,
    })
    // When polled while host running=true differs from client running=false, and again when matching
    await controller.pollOnce('m-run')
    await controller.pollOnce('m-run')
    // Then running was restored once and change guard made the second poll a no-op
    expect(manager.rows['m-run']).toEqual({ blank: false, running: true })
    expect(manager.calls).toEqual([['m-run', true]])
    // When host running flips to false or a non-mirror id is polled, only mirror mismatch updates
    hostRunning = false
    await controller.pollOnce('m-run')
    await controller.pollOnce('plain-run')
    expect(manager.rows['m-run'].running).toBe(false)
    expect(manager.rows['plain-run'].running).toBe(false)
    expect(manager.calls).toEqual([['m-run', true], ['m-run', false]])
    controller.dispose()
  })
  it('operator polling status retires dropped background request ids only for mirror sessions', async () => {
    // Given a mirror and a client session registry tracking retirements
    const retired: string[] = []
    const sessions = {
      list: { getSnapshot: () => ({ byId: { 'm-drop': { running: false } } }) },
      handleSessionStatus: () => undefined,
      binding: (id: string) => id === 'm-drop' ? { session: { retireFailedSubmission: (rid: string) => { retired.push(rid) } } } : undefined,
    }
    const transport = fakeTransport({ nativeMirrorStatus: async () => ({ localSessionId: 'm-drop', title: 'Claude', profileName: 'Claude', status: 'idle', running: false, droppedRequestIds: ['q-drop-1'] }) })
    const controller = new MirrorPermissionController({ transport, bridge: createMirrorBridge(['m-drop']), getPublisher: () => undefined, pollMs: 0, getSessions: () => sessions })
    // When polling mirror and non-mirror sessions, Then only the mirror dropped ids retire
    await controller.pollOnce('m-drop')
    await controller.pollOnce('plain-other')
    expect(retired).toEqual(['q-drop-1'])
    controller.dispose()
  })
})