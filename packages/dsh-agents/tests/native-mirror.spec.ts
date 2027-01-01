import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { bindNativeMirrorDeletionEvents, NATIVE_MIRROR_REGISTRY_FILE, NativeAgentMirror, type NativeMirrorData, type NativeMirrorSession, type NativeMirrorSessionDataService, type NativeMirrorSessionStore } from '../src/host/native-mirror.ts'
import { NativeLaunchCoordinator } from '../src/host/native-launch.ts'
import type { AgentsHostService } from '../src/host/service.ts'
import type { HarnessHostFace } from '../src/host/harness-service.ts'
import { HARNESS_PROMPT_MAX_LENGTH, type HarnessEntryKind, type HarnessLiveSessionView, type HarnessPermissionView, type HarnessProfile, type HarnessToolView, type HarnessTranscriptEntry } from '../src/protocol.ts'

const NOW = 1_700_000_000_000
const roots: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-native-mirror-'))
  roots.push(dir)
  return dir
}

afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function profileOf(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return {
    id: 'agy',
    name: 'agy',
    adapter: 'antigravity',
    enabled: true,
    transport: 'local',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

interface StoredEvent {
  type: string
  seq: number
  data: unknown
  surfaceOp?: unknown
}

class FakeSessionLog implements NativeMirrorSession {
  readonly id: string
  readonly events: StoredEvent[] = []
  constructor(id: string) { this.id = id }
  get seq(): number { return this.events.length }
  append(type: string, data: unknown, opts?: unknown): unknown {
    const extra = typeof opts === 'object' && opts !== null ? opts as Record<string, unknown> : {}
    const event: StoredEvent = { type, seq: this.events.length, data, ...extra }
    this.events.push(event)
    return event
  }
  ofType(type: string): StoredEvent[] {
    return this.events.filter(event => event.type === type)
  }
}

interface FakeDataHandle extends NativeMirrorData {
  readonly log: FakeSessionLog
}

class FakeSessionDataService implements NativeMirrorSessionDataService {
  readonly logs = new Map<string, FakeSessionLog>()
  readonly headers: Record<string, unknown>[] = []
  readonly closedDataIds: string[] = []
  failCreate = false
  private handleFor(log: FakeSessionLog): FakeDataHandle {
    return { log, flush: async () => undefined, close: async () => { this.closedDataIds.push(log.id) } }
  }
  async create(header: Record<string, unknown>): Promise<NativeMirrorData> {
    if (this.failCreate) throw new Error('sessionData.create failed')
    this.headers.push(header)
    const log = new FakeSessionLog(String(header.id))
    this.logs.set(log.id, log)
    return this.handleFor(log)
  }
  async open(id: string, _options: { mode: 'write' }): Promise<NativeMirrorData> {
    const log = this.logs.get(id)
    if (log === undefined) throw new Error('no stored session ' + id)
    return this.handleFor(log)
  }
}

class FakeSessionStore implements NativeMirrorSessionStore {
  readonly announced: string[] = []
  readonly detached: string[] = []
  failAnnounce = false
  prepare(data: NativeMirrorData, _options: { mode: 'create' | 'restore' }): NativeMirrorSession {
    return (data as FakeDataHandle).log
  }
  enter(session: NativeMirrorSession): () => void {
    let attached = true
    return () => { if (attached) { attached = false; this.detached.push(session.id) } }
  }
  announce(session: NativeMirrorSession): void {
    if (this.failAnnounce) throw new Error('announce failed')
    this.announced.push(session.id)
  }
}

interface FakeLive {
  view: HarnessLiveSessionView
  openThoughtId?: number
  openAssistantId?: number
  entryTurns: Map<number, number>
  turnCounter: number
  seqCounter: number
}

class FakeHarnessRuntime {
  readonly profileList: HarnessProfile[]
  readonly liveMap = new Map<string, FakeLive>()
  readonly opens: Array<{ profileId: string; baseCwd: string }> = []
  readonly sent: Array<{ id: string; text: string }> = []
  readonly cancels: string[] = []
  readonly closedSessions: string[] = []
  openAttempts = 0
  failOpen = false
  failCancel = false
  failMessage = false
  readonly permissionAnswers: Array<{ id: string; requestId: string; optionId: string }> = []
  private openCounter = 0

  constructor(profile: HarnessProfile) {
    this.profileList = [profile]
  }

  private liveOf(id: string): FakeLive {
    const live = this.liveMap.get(id)
    if (live === undefined) throw new Error('no fake harness session ' + id)
    return live
  }

  private pushEntry(live: FakeLive, kind: HarnessEntryKind, text: string, tool?: HarnessToolView): number {
    const seq = live.seqCounter++
    const entry: HarnessTranscriptEntry = { seq, kind, text, createdAt: NOW + seq, ...(tool === undefined ? {} : { tool }) }
    live.view = { ...live.view, transcript: [...live.view.transcript, entry], nextSeq: seq + 1, updatedAt: NOW + seq }
    live.entryTurns.set(seq, live.turnCounter)
    return seq
  }

  openSession = async (profile: HarnessProfile, options: { baseCwd: string }): Promise<{ id: string }> => {
    this.openAttempts += 1
    if (this.failOpen) throw new Error('openSession failed')
    this.openCounter += 1
    const id = 'hs-' + String(this.openCounter)
    this.opens.push({ profileId: profile.id, baseCwd: options.baseCwd })
    this.liveMap.set(id, {
      view: {
        id,
        profileId: profile.id,
        profileName: profile.name,
        adapter: profile.adapter,
        transport: profile.transport,
        cwd: options.baseCwd,
        status: 'idle',
        permissions: profile.permissions ?? 'auto',
        createdAt: NOW,
        updatedAt: NOW,
        transcript: [],
        nextSeq: 1,
        canFollowUp: true,
      },
      entryTurns: new Map(),
      turnCounter: 0,
      seqCounter: 1,
    })
    return { id }
  }

  message = (id: string, text: string): HarnessLiveSessionView => {
    if (this.failMessage) throw new Error('CLI message failed')
    const live = this.liveOf(id)
    this.sent.push({ id, text })
    live.turnCounter += 1
    live.view = { ...live.view, activeTurn: { id: live.turnCounter, startedAt: NOW }, status: 'running', canFollowUp: false }
    this.pushEntry(live, 'user', text)
    return live.view
  }




  cancelSession = async (id: string): Promise<HarnessLiveSessionView> => {
    this.cancels.push(id)
    if (this.failCancel) throw new Error('cancelSession failed')
    const live = this.liveOf(id)
    delete live.openThoughtId
    delete live.openAssistantId
    live.view = { ...live.view, activeTurn: undefined, status: 'idle', canFollowUp: true }
    return live.view
  }

  respondPermission = async (id: string, requestId: string, optionId: string): Promise<HarnessLiveSessionView> => {
    this.permissionAnswers.push({ id, requestId, optionId })
    const live = this.liveOf(id)
    const { permission: _cleared, ...rest } = live.view
    void _cleared
    live.view = { ...rest, status: 'running' }
    return live.view
  }

  appendDelta(harnessId: string, kind: 'thought' | 'assistant', delta: string): number {
    const live = this.liveOf(harnessId)
    const openKey = kind === 'thought' ? 'openThoughtId' : 'openAssistantId'
    const openId = live[openKey]
    if (openId !== undefined) {
      live.view = {
        ...live.view,
        transcript: live.view.transcript.map(entry => entry.seq === openId ? { ...entry, text: entry.text + delta } : entry),
      }
      return openId
    }
    const seq = this.pushEntry(live, kind, delta)
    live[openKey] = seq
    return seq
  }

  openSeqsOf(live: FakeLive): number[] {
    const seqs: number[] = []
    if (live.openThoughtId !== undefined) seqs.push(live.openThoughtId)
    if (live.openAssistantId !== undefined) seqs.push(live.openAssistantId)
    return seqs
  }

  appendError(harnessId: string, text: string): void {
    this.pushEntry(this.liveOf(harnessId), 'error', text)
  }

  closeSession = async (id: string): Promise<void> => {
    this.closedSessions.push(id)
    const live = this.liveMap.get(id)
    if (live !== undefined) live.view = { ...live.view, activeTurn: undefined, status: 'closed', canFollowUp: false }
  }

  updateTool(harnessId: string, tool: HarnessToolView): void {
    const live = this.liveOf(harnessId)
    const existing = [...live.view.transcript].reverse().find(entry => entry.kind === 'tool' && entry.tool?.id === tool.id)
    if (existing !== undefined) {
      live.view = { ...live.view, transcript: live.view.transcript.map(entry => entry.seq === existing.seq ? { ...entry, text: tool.title, tool } : entry) }
      return
    }
    delete live.openThoughtId
    delete live.openAssistantId
    this.pushEntry(live, 'tool', tool.title, tool)
  }

  setPermission(harnessId: string, permission: HarnessPermissionView | undefined): void {
    const live = this.liveOf(harnessId)
    const next = { ...live.view }
    if (permission === undefined) delete next.permission
    else next.permission = permission
    live.view = { ...next, status: permission === undefined ? 'running' : 'waiting-permission' }
  }

  endTurn(harnessId: string, status: 'idle' | 'closed' | 'failed' = 'idle'): void {
    const live = this.liveOf(harnessId)
    delete live.openThoughtId
    delete live.openAssistantId
    live.view = { ...live.view, activeTurn: undefined, status, canFollowUp: status === 'idle' }
  }

  openSeqs(harnessId: string): number[] {
    return this.openSeqsOf(this.liveOf(harnessId))
  }

  face(): HarnessHostFace {
    return {
      profiles: () => [...this.profileList],
      adapterInfos: () => [{ id: 'antigravity', label: 'Antigravity', description: '', defaultCommand: 'agy', defaultArgs: [] }],
      get: (id: string) => this.profileList.find(profile => profile.id === id),
      save: () => { throw new Error('unused save') },
      delete: () => { throw new Error('unused delete') },
      probe: async () => '',
      startRun: async () => { throw new Error('unused startRun') },
      sshHosts: () => [],
      toolNameFor: (profile: HarnessProfile) => 'subagent_' + profile.id,
      adapterLabel: () => 'Antigravity',
      onChange: () => () => {},
      openSession: this.openSession,
      closeSession: this.closeSession,
      message: this.message,
      cancelSession: this.cancelSession,
            respondPermission: this.respondPermission,
      live: (query: { id?: string } = {}) => [...this.liveMap.values()].map(live => live.view).filter(view => query.id === undefined || view.id === query.id),
      sessionSnapshot: (id: string) => {
        const live = this.liveMap.get(id)
        return live === undefined ? undefined : { view: live.view, openSeqs: this.openSeqsOf(live), entryTurns: live.entryTurns, turnCounter: live.turnCounter }
      },
      onSessionChange: () => () => {},
    } as unknown as HarnessHostFace
  }
}

function setup(options: { profile?: HarnessProfile; firstPromptPrefix?: string; dir?: string } = {}) {
  const profile = options.profile ?? profileOf()
  const harness = new FakeHarnessRuntime(profile)
  const data = new FakeSessionDataService()
  const store = new FakeSessionStore()
  const emitted: Array<{ event: string; args: unknown[] }> = []
  const mirror = new NativeAgentMirror({
    harness: harness.face(),
    getService: name => name === 'sessionData' ? data : name === 'sessions' ? store : undefined,
    emit: (event, ...args) => { emitted.push({ event, args }) },
    dir: options.dir ?? tempDir(),
    now: () => NOW,
    sweepMs: 0,
  })
  const logOf = (localId: string): FakeSessionLog => {
    const log = data.logs.get(localId)
    if (log === undefined) throw new Error('no local log for ' + localId)
    return log
  }
  const harnessIdOf = (localId: string): string => harness.opens.length > 0
    ? 'hs-' + String(harness.opens.length)
    : localId
  return { mirror, harness, data, store, emitted, logOf, harnessIdOf, firstPromptPrefix: options.firstPromptPrefix }
}

function framesOf(emitted: Array<{ event: string; args: unknown[] }>): Array<Record<string, unknown>> {
  return emitted.filter(item => item.event === 'agent/assistant-stream').map(item => (item.args[0] as { frame: Record<string, unknown> }).frame)
}

function setupDeletionHarness(options: { dir?: string; syncDebounceMs?: number } = {}) {
  const dir = options.dir ?? tempDir()
  const profile = profileOf()
  const harness = new FakeHarnessRuntime(profile)
  const data = new FakeSessionDataService()
  const store = new FakeSessionStore()
  const emitted: Array<{ event: string; args: unknown[] }> = []
  const archiveCalls: string[] = []
  const changeListeners: Array<(sessionId: string) => void> = []
  let detachCalls = 0
  const originalEnter = store.enter.bind(store)
  store.enter = (session) => {
    const detach = originalEnter(session)
    return () => { detachCalls += 1; detach() }
  }
  const face = harness.face()
  face.onSessionChange = (listener: (sessionId: string) => void) => {
    changeListeners.push(listener)
    return () => undefined
  }
  const mirror = new NativeAgentMirror({
    harness: face,
    getService: name => name === 'sessionData' ? data : name === 'sessions' ? store : name === 'workspaceRegistry' ? { archiveSession: async (id: string) => { archiveCalls.push(id) } } : undefined,
    emit: (event, ...args) => { emitted.push({ event, args }) },
    dir,
    now: () => NOW,
    ...(options.syncDebounceMs === undefined ? { sweepMs: 0 } : { syncDebounceMs: options.syncDebounceMs, sweepMs: 1_000 }),
  })
  return {
    mirror, harness, data, store, emitted, dir, archiveCalls, changeListeners,
    detachCount: () => detachCalls,
  }
}

function readPersistedMirrorIds(dir: string): string[] {
  const parsed = JSON.parse(readFileSync(join(dir, NATIVE_MIRROR_REGISTRY_FILE), 'utf8')) as { mirrors: Array<{ localId: string }> }
  return parsed.mirrors.map(row => row.localId)
}

describe('native agent mirror', () => {
  it('operator opening a native harness mirror announces one local session carrying its title and working directory', async () => {
    // Given a configured harness profile and clean mirror stores
    const { mirror, store, logOf, data } = setup()
    // When a native mirror session is opened for the profile
    const opened = await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work/project' })
    // Then the local session is announced with title and cwd and no agent preset pin
    expect(mirror.ids()).toEqual([opened.sessionId])
    expect(store.announced).toEqual([opened.sessionId])
    expect(data.headers[0]).toMatchObject({ id: opened.sessionId, cwd: '/work/project', isSeeded: false, delegationDepth: 0 })
    expect(data.headers[0]?.agentPreset).toBeUndefined()
    expect(logOf(opened.sessionId).ofType('session/title')[0]?.data).toMatchObject({ title: 'agy' })
    mirror.dispose()
  })

  it('operator chatting in a mirror streams open text transiently and commits clean durable user and assistant messages', async () => {
    // Given a mirror with a first-turn member brief prefix
    const { mirror, harness, logOf, emitted } = setup()
    const opened = await mirror.open({ profile: profileOf(), title: 'Reviewer', baseCwd: '/work', firstPromptPrefix: '角色简报' })
    const localId = opened.sessionId
    const log = logOf(localId)
    // When the user sends a first prompt through the native mirror
    await mirror.prompt({ localSessionId: localId, text: '你好', requestId: 'req-1' })
    const userEvents = log.ofType('user/message')
    expect(harness.sent[0]?.text).toBe('角色简报\n\n你好')
    expect(userEvents).toHaveLength(1)
    expect(userEvents[0]?.data).toMatchObject({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user', rpcId: 'req-1' } })
    expect(userEvents[0]?.surfaceOp).toBe('append')

    // When open thought deltas arrive on the same transcript entry before it closes
    const hsId = harness.opens[0] === undefined ? '' : 'hs-1'
    harness.appendDelta(hsId, 'thought', '先想')
    mirror.syncNow()
    harness.appendDelta(hsId, 'thought', '一下')
    mirror.syncNow()
    // Then live frames carry only the incremental suffix and nothing is committed durably yet
    expect(log.ofType('assistant/message')).toHaveLength(0)
    const streamed = framesOf(emitted)
    expect(streamed[0]?.type).toBe('start')
    const deltaTexts = streamed.filter(frame => frame.type === 'chunk').map(frame => (frame.chunk as { text: string }).text)
    expect(deltaTexts).toEqual(['先想', '一下'])

    // When the thought closes and an assistant text segment completes the turn, Then one durable message carries both blocks
    harness.appendDelta(hsId, 'assistant', '回答完毕')
    harness.endTurn(hsId)
    mirror.syncNow()
    const assistantEvents = log.ofType('assistant/message')
    expect(assistantEvents).toHaveLength(1)
    expect(assistantEvents[0]?.data).toMatchObject({
      message: { content: [{ type: 'reasoning', text: '先想一下' }, { type: 'text', text: '回答完毕' }] },
    })
    expect(assistantEvents[0]?.surfaceOp).toBe('append')
    const lastFrame = framesOf(emitted).at(-1)
    expect(lastFrame).toMatchObject({ type: 'end', index: 2, outcome: { kind: 'committed', seq: assistantEvents[0]?.seq } })
    expect(log.ofType('turn/end').at(-1)?.data).toEqual({ turn: 1, reason: { kind: 'completed' } })
    const statuses = emitted.filter(item => item.event === 'api-session/status').map(item => item.args)
    expect(statuses.at(-1)).toEqual([localId, false])
    mirror.dispose()
  })

  it('operator seeing an in-progress tool in a mirror gets tool events only once the tool reaches a terminal status', async () => {
    // Given a mirror with a running turn
    const { mirror, harness, logOf } = setup()
    const { sessionId } = await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work' })
    await mirror.prompt({ localSessionId: sessionId, text: '列目录' })
    // When a tool is still in progress, only the assistant text commits
    harness.appendDelta('hs-1', 'assistant', '我来查看')
    harness.updateTool('hs-1', { id: 't-1', title: 'ls -la', kind: 'execute', status: 'in_progress' })
    mirror.syncNow()
    // Then no tool result has been materialized yet
    expect(logOf(sessionId).ofType('tool/result')).toHaveLength(0)
    // When the tool completes and the turn settles, one tool step carries call and result
    harness.updateTool('hs-1', { id: 't-1', title: 'ls -la', kind: 'execute', status: 'completed', content: 'file.txt' })
    harness.endTurn('hs-1')
    mirror.syncNow()
    const log = logOf(sessionId)
    const calls = log.ofType('tool/call')
    const results = log.ofType('tool/result')
    expect(calls).toHaveLength(1)
    expect(results).toHaveLength(1)
    const callData = calls[0]?.data as { turn: number; step: number; callId: string; name: string }
    expect(callData).toMatchObject({ turn: 1, step: 2, callId: 'harness-call-3', name: 'harness_execute' })
    expect(results[0]?.data).toMatchObject({
      turn: 1,
      step: 2,
      message: { toolCallId: callData.callId, isError: false, content: [{ type: 'text', text: 'file.txt' }] },
    })
    expect(JSON.stringify(results[0]?.data)).toContain('file.txt')
    mirror.dispose()
  })

  it('operator sending a second prompt while a turn is running queues it until the turn settles', async () => {
    // Given an open mirror whose first prompt started a running turn
    const { mirror, harness, logOf } = setup()
    const { sessionId } = await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work', firstPromptPrefix: '简报' })
    await mirror.prompt({ localSessionId: sessionId, text: '第一问' })
    // When the operator queues another message mid-turn, the CLI is not prompted concurrently
    await mirror.prompt({ localSessionId: sessionId, text: '第二问' })
    // Then only the first prompt reached the CLI
    expect(harness.sent.map(item => item.text)).toEqual(['简报\n\n第一问'])
    // When the running turn ends and the mirror flushes its queue, the queued prompt runs on turn two
    harness.endTurn('hs-1')
    await mirror.flush(sessionId)
    expect(harness.sent.map(item => item.text)).toEqual(['简报\n\n第一问', '第二问'])
    expect(logOf(sessionId).ofType('turn/start').map(event => (event.data as { turn: number }).turn)).toEqual([1, 2])
    mirror.dispose()
  })

  it('operator prompting after the CLI process closed continues in the same native log on a fresh CLI session with brief resent', async () => {
    // Given a completed first turn and a mirror carrying a brief prefix
    const { mirror, harness, logOf } = setup()
    const { sessionId } = await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work', firstPromptPrefix: '成员简报' })
    await mirror.prompt({ localSessionId: sessionId, text: '第一问' })
    harness.endTurn('hs-1')
    await mirror.flush(sessionId)
    // When the old CLI session is closed and the operator sends a follow-up in the same session
    harness.endTurn('hs-1', 'closed')
    await mirror.prompt({ localSessionId: sessionId, text: '隔天继续' })
    // Then a second CLI process was opened and local turn numbering stays monotonic in one log
    expect(harness.opens).toHaveLength(2)
    expect(harness.opens[1]?.baseCwd).toBe('/work')
    expect(harness.sent.at(-1)?.text).toBe('成员简报\n\n隔天继续')
    expect(logOf(sessionId).ofType('turn/start').map(event => (event.data as { turn: number }).turn)).toEqual([1, 2])
    expect(logOf(sessionId).ofType('user/message').map(event => (event.data as { content: Array<{ text: string }> }).content[0]?.text)).toEqual(['第一问', '隔天继续'])
    mirror.dispose()
  })

  it('operator cancelling a running mirror turn cancels the CLI and records an aborted turn end', async () => {
    // Given a mirror turn in progress
    const { mirror, harness, logOf } = setup()
    const { sessionId } = await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work' })
    await mirror.prompt({ localSessionId: sessionId, text: '长跑任务' })
    // When the native stop control cancels the mirror session
    await mirror.cancel(sessionId)
    // Then the harness cancel ran and the durable log closed the turn as user-aborted
    expect(harness.cancels).toEqual(['hs-1'])
    expect(logOf(sessionId).ofType('turn/end').at(-1)?.data).toEqual({ turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    expect(mirror.status(sessionId).running).toBe(false)
    mirror.dispose()
  })

  it('operator answering a manual permission through the mirror resolves the exact option on the harness session', async () => {
    // Given a mirror whose harness turn is waiting on a manual permission
    const { mirror, harness } = setup({ profile: profileOf({ permissions: 'manual' }) })
    const { sessionId } = await mirror.open({ profile: profileOf({ permissions: 'manual' }), title: 'agy', baseCwd: '/work' })
    await mirror.prompt({ localSessionId: sessionId, text: '执行命令' })
    harness.setPermission('hs-1', {
      requestId: 'perm-1',
      title: 'Allow bash?',
      options: [
        { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
      ],
    })
    mirror.syncNow()
    expect(mirror.status(sessionId).permission?.requestId).toBe('perm-1')
    // When the operator chooses allow once
    await mirror.permission({ localSessionId: sessionId, requestId: 'perm-1', optionId: 'allow-1' })
    // Then the CLI session received that option and no permission remains pending
    expect(harness.permissionAnswers).toEqual([{ id: 'hs-1', requestId: 'perm-1', optionId: 'allow-1' }])
    expect(mirror.status(sessionId).permission).toBeUndefined()
    mirror.dispose()
  })

  it('operator reopening the host mirror registry after disposal restores the local conversation for continued prompts', async () => {
    // Given a persisted mirror session with one completed turn
    const dir = tempDir()
    const data = new FakeSessionDataService()
    const store = new FakeSessionStore()
    const profile = profileOf()
    const harnessA = new FakeHarnessRuntime(profile)
    const first = new NativeAgentMirror({
      harness: harnessA.face(),
      getService: name => name === 'sessionData' ? data : store,
      emit: () => undefined,
      dir,
      sweepMs: 0,
    })
    const opened = await first.open({ profile, title: 'agy', baseCwd: '/work' })
    await first.prompt({ localSessionId: opened.sessionId, text: '第一轮' })
    harnessA.endTurn('hs-1')
    await first.flush(opened.sessionId)
    first.dispose()
    // When a fresh mirror instance restores from the same directory and logs
    const harnessB = new FakeHarnessRuntime(profile)
    const restored = new NativeAgentMirror({
      harness: harnessB.face(),
      getService: name => name === 'sessionData' ? data : store,
      emit: () => undefined,
      dir,
      sweepMs: 0,
    })
    await restored.restore()
    await restored.prompt({ localSessionId: opened.sessionId, text: '重启后继续' })
    // Then the restored session keeps its id, title and turn numbering across the process restart
    expect(restored.ids()).toEqual([opened.sessionId])
    expect(restored.status(opened.sessionId).title).toBe('agy')
    const log = data.logs.get(opened.sessionId)!
    expect(log.ofType('turn/start').map(event => (event.data as { turn: number }).turn)).toEqual([1, 2])
    expect(log.ofType('user/message').at(-1)?.data).toMatchObject({ content: [{ type: 'text', text: '重启后继续' }] })
    restored.dispose()
  })

  it('operator opening a mirror when sessionData.create rejects closes the already-spawned harness CLI handle', async () => {
    // Given a mirror whose sessionData service rejects create
    const { mirror, harness, data } = setup()
    data.failCreate = true
    // When opening a mirror fails on sessionData.create
    const failure = await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work' }).then(() => undefined, (error: unknown) => error)
    // Then the failure propagates and the spawned CLI handle was closed with no local records kept
    expect(failure).toBeInstanceOf(Error)
    expect(harness.closedSessions).toEqual(['hs-1'])
    expect(mirror.ids()).toEqual([])
    expect(data.logs.size).toBe(0)
  })

  it('operator opening a mirror without sessionData service fails before spawning a harness CLI process', async () => {
    // Given a mirror host context missing sessionData
    const profile = profileOf()
    const harness = new FakeHarnessRuntime(profile)
    const mirror = new NativeAgentMirror({
      harness: harness.face(),
      getService: name => name === 'sessions' ? new FakeSessionStore() : undefined,
      emit: () => undefined,
      dir: tempDir(),
      sweepMs: 0,
    })
    // When opening a mirror is attempted
    const failure = await mirror.open({ profile, title: 'agy', baseCwd: '/work' }).then(() => undefined, (error: unknown) => error)
    // Then it refuses with harness-adapter-unavailable and never spawns a CLI
    expect((failure as { code?: unknown }).code).toBe('harness-adapter-unavailable')
    expect(harness.openAttempts).toBe(0)
    mirror.dispose()
  })

  it('operator opening a mirror whose announce fails closes both local data handle and spawned CLI handle', async () => {
    // Given a mirror store whose announce throws
    const { mirror, harness, data, store } = setup()
    store.failAnnounce = true
    // When opening the mirror fails during announce
    await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work' }).then(() => undefined, () => undefined)
    const localIds = [...data.logs.keys()]
    // Then cleanup detached the local session, closed its data and closed the CLI handle
    expect(localIds).toHaveLength(1)
    expect(data.closedDataIds).toEqual(localIds)
    expect(store.detached).toEqual(localIds)
    expect(harness.closedSessions).toEqual(['hs-1'])
    expect(mirror.ids()).toEqual([])
  })

  it('user failing firstMessage during mirror launch discards the mirror from records, registry and sidebar store', async () => {
    // Given a real mirror and coordinator whose CLI refuses the first message
    const dir = tempDir()
    const profile = profileOf({ id: 'claude', name: 'Claude', adapter: 'claude-code' })
    const harness = new FakeHarnessRuntime(profile)
    const data = new FakeSessionDataService()
    const store = new FakeSessionStore()
    const mirror = new NativeAgentMirror({
      harness: harness.face(),
      getService: name => name === 'sessionData' ? data : store,
      emit: () => undefined,
      dir,
      sweepMs: 0,
    })
    harness.failMessage = true
    const coordinator = new NativeLaunchCoordinator({ service: {} as unknown as AgentsHostService, harness: harness.face(), mirror })
    // When launching with a firstMessage that the harness rejects
    const failure = await coordinator.launch({ target: { kind: 'harness', harnessId: 'claude' }, firstMessage: '立刻失败的首条消息' }).then(() => undefined, (error: unknown) => error)
    const registry = JSON.parse(readFileSync(dir + '/' + NATIVE_MIRROR_REGISTRY_FILE, 'utf8')) as { mirrors: unknown[] }
    // Then original error rethrows, records and registry are empty, CLI and data closed, and restore finds nothing
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe('CLI message failed')
    expect(mirror.ids()).toEqual([])
    expect(registry.mirrors).toEqual([])
    expect(harness.closedSessions).toEqual(['hs-1'])
    expect(store.detached).toHaveLength(1)
    expect(data.closedDataIds).toEqual(store.detached)
    const restarted = new NativeAgentMirror({
      harness: new FakeHarnessRuntime(profile).face(),
      getService: name => name === 'sessionData' ? data : new FakeSessionStore(),
      emit: () => undefined,
      dir,
      sweepMs: 0,
    })
    await restarted.restore()
    expect(restarted.ids()).toEqual([])
    restarted.dispose()
    mirror.dispose()
  })

  it('user cancelling a mirror with queued requestIds returns dropped ids and clears cancelRequested even if CLI cancel rejects', async () => {
    // Given a running mirror turn with a second prompt queued behind it
    const { mirror, harness, logOf } = setup()
    const { sessionId } = await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work' })
    await mirror.prompt({ localSessionId: sessionId, text: '第一问', requestId: 'req-1' })
    await mirror.prompt({ localSessionId: sessionId, text: '排队问题', requestId: 'req-queued' })
    harness.failCancel = true
    // When native cancel runs while harness.cancelSession rejects
    const cancelled = await mirror.cancel(sessionId)
    // Then cancel still succeeds reporting the dropped request id and queue was cleared
    expect(cancelled).toEqual({ accepted: true, droppedRequestIds: ['req-queued'] })
    expect(harness.sent.map(item => item.text)).toEqual(['第一问'])
    // When the still-open harness turn later completes normally, its turn/end is completed not aborted
    harness.failCancel = false
    harness.endTurn('hs-1')
    mirror.syncNow()
    expect(logOf(sessionId).ofType('turn/end').at(-1)?.data).toEqual({ turn: 1, reason: { kind: 'completed' } })
    mirror.dispose()
  })

  it('user cancelling a healthy running mirror drops queued requestIds and records an aborted turn end', async () => {
    // Given a running mirror turn with one queued follow-up
    const { mirror, logOf } = setup()
    const { sessionId } = await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work' })
    await mirror.prompt({ localSessionId: sessionId, text: '长跑', requestId: 'req-run' })
    await mirror.prompt({ localSessionId: sessionId, text: '排队追问', requestId: 'req-q1' })
    await mirror.prompt({ localSessionId: sessionId, text: '排队二', requestId: 'req-q2' })
    // When cancelling through the host mirror cancel method
    const result = await mirror.cancel(sessionId)
    // Then both queued requestIds are reported for client retirement and turn aborts
    expect(result).toEqual({ accepted: true, droppedRequestIds: ['req-q1', 'req-q2'] })
    expect(logOf(sessionId).ofType('turn/end').at(-1)?.data).toEqual({ turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    mirror.dispose()
  })

  it('operator oversized queued prompt in background drain is dropped once with session error while next prompt still runs', async () => {
    // Given a busy mirror with an oversized prompt and a normal prompt queued behind it
    const { mirror, harness, emitted, logOf } = setup()
    const { sessionId } = await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work' })
    await mirror.prompt({ localSessionId: sessionId, text: '首轮占用' })
    await mirror.prompt({ localSessionId: sessionId, text: 'X'.repeat(HARNESS_PROMPT_MAX_LENGTH + 20), requestId: 'req-oversize' })
    await mirror.prompt({ localSessionId: sessionId, text: '正常排队消息', requestId: 'req-normal' })
    // When the running turn ends and the background sweep drains the queue
    harness.endTurn('hs-1')
    mirror.syncNow()
    await mirror.flush(sessionId)
    mirror.syncNow()
    // Then oversized item was dropped once with api-session/error and never sent to CLI, and normal prompt was delivered
    const errors = emitted.filter(item => item.event === 'api-session/error').map(item => item.args)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.[0]).toBe(sessionId)
    expect(String(errors[0]?.[1])).toContain('dropped')
    expect(harness.sent.map(item => item.text)).toEqual(['首轮占用', '正常排队消息'])
    const userTexts = logOf(sessionId).ofType('user/message').map(event => (event.data as { content: Array<{ text: string }> }).content[0]?.text)
    expect(userTexts).toEqual(['首轮占用', '正常排队消息'])
    mirror.dispose()
  })

  it('operator background reopen failures pause delivery after three attempts without dropping queue and a new prompt resumes', async () => {
    // Given a mirror with a queued follow-up and a closed CLI whose reopen persistently fails
    const { mirror, harness, emitted } = setup()
    const { sessionId } = await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work' })
    await mirror.prompt({ localSessionId: sessionId, text: '当前轮' })
    await mirror.prompt({ localSessionId: sessionId, text: '排队待重开' })
    harness.endTurn('hs-1', 'closed')
    harness.failOpen = true
    const attemptsBefore = harness.openAttempts
    // When background flush/sweeps run against a failing reopen
    await mirror.flush(sessionId)
    await mirror.flush(sessionId)
    mirror.syncNow()
    // Then exactly three reopen attempts happened and further sweeps stop spawning processes with a paused error emitted
    expect(harness.openAttempts - attemptsBefore).toBe(3)
    const pauseErrors = emitted.filter(item => item.event === 'api-session/error').map(item => item.args)
    expect(pauseErrors.some(args => String(args[1]).includes('paused'))).toBe(true)
    expect(harness.sent.some(item => item.text === '排队待重开')).toBe(false)
    // When a new explicit prompt arrives after harness recovers, queue pause resets and queued work resumes
    harness.failOpen = false
    await mirror.prompt({ localSessionId: sessionId, text: '恢复提示' })
    expect(harness.sent.map(item => item.text)).toEqual(['当前轮', '排队待重开'])
    harness.endTurn('hs-' + String(harness.opens.length))
    await mirror.flush(sessionId)
    expect(harness.sent.map(item => item.text)).toEqual(['当前轮', '排队待重开', '恢复提示'])
    mirror.dispose()
  })

  it('operator foreground prompt throws immediately on reopen failure without retrying three times', async () => {
    // Given a mirror whose CLI closed and reopen fails, with an empty queue
    const { mirror, harness } = setup()
    const { sessionId } = await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work' })
    harness.endTurn('hs-1', 'closed')
    harness.failOpen = true
    const attemptsBefore = harness.openAttempts
    // When a foreground prompt triggers a reopen
    const failure = await mirror.prompt({ localSessionId: sessionId, text: '直接发送' }).then(() => undefined, (error: unknown) => error)
    // Then it rejects on the first failure without consuming retries
    expect(failure).toBeInstanceOf(Error)
    expect(harness.openAttempts - attemptsBefore).toBe(1)
    mirror.dispose()
  })

  it('operator harness error entries close turn with error reason and api-session error instead of model assistant bubbles', async () => {
    // Given a mirror turn in progress
    const { mirror, harness, logOf, emitted } = setup()
    const { sessionId } = await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work' })
    await mirror.prompt({ localSessionId: sessionId, text: '触发认证失败' })
    // When the CLI emits an error transcript entry and fails the turn
    harness.appendError('hs-1', 'Authentication required')
    harness.endTurn('hs-1', 'failed')
    mirror.syncNow()
    const log = logOf(sessionId)
    // Then no model assistant bubble is written, turn/end carries bounded LlmFailure, and api-session/error fires
    expect(log.ofType('assistant/message')).toEqual([])
    expect(log.ofType('turn/end').at(-1)?.data).toEqual({
      turn: 1,
      reason: { kind: 'error', error: { message: 'Authentication required', code: 'UNKNOWN' } },
    })
    const errorEvents = emitted.filter(item => item.event === 'api-session/error').map(item => item.args)
    expect(errorEvents).toContainEqual([sessionId, 'Authentication required'])
    // When a later turn succeeds normally, its turn/end is completed rather than inheriting the error
    harness.endTurn('hs-1', 'idle')
    await mirror.prompt({ localSessionId: sessionId, text: '重试正常问题' })
    harness.endTurn('hs-1')
    mirror.syncNow()
    expect(log.ofType('turn/end').at(-1)?.data).toEqual({ turn: 2, reason: { kind: 'completed' } })
    mirror.dispose()
  })

  it('operator failed harness session status without error transcript still closes turn/end as error', async () => {
    // Given a mirror turn running on a harness session
    const { mirror, harness, logOf } = setup()
    const { sessionId } = await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work' })
    await mirror.prompt({ localSessionId: sessionId, text: '进程退出场景' })
    // When the harness session status becomes failed without an error entry
    harness.endTurn('hs-1', 'failed')
    mirror.syncNow()
    // Then turn/end reason is error with bounded fallback message
    expect(logOf(sessionId).ofType('turn/end').at(-1)?.data).toEqual({
      turn: 1,
      reason: { kind: 'error', error: { message: 'the harness turn failed', code: 'UNKNOWN' } },
    })
    mirror.dispose()
  })

  it('operator restoring a mirror with open turn state appends no duplicate step/end or turn/end closers', async () => {
    // Given a persisted mirror log whose turn and step were already closed on disk by sessionData.open write mode
    const dir = tempDir()
    const data = new FakeSessionDataService()
    const profile = profileOf()
    const harnessA = new FakeHarnessRuntime(profile)
    const first = new NativeAgentMirror({
      harness: harnessA.face(),
      getService: name => name === 'sessionData' ? data : new FakeSessionStore(),
      emit: () => undefined,
      dir,
      sweepMs: 0,
    })
    const opened = await first.open({ profile, title: 'agy', baseCwd: '/work' })
    await first.prompt({ localSessionId: opened.sessionId, text: '未完成的轮次' })
    first.dispose()
    const log = data.logs.get(opened.sessionId)!
    log.append('step/end', { turn: 1, step: 1 })
    log.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
    // When restore opens the persisted mirror whose registry still records open flags
    const restored = new NativeAgentMirror({
      harness: new FakeHarnessRuntime(profile).face(),
      getService: name => name === 'sessionData' ? data : new FakeSessionStore(),
      emit: () => undefined,
      dir,
      sweepMs: 0,
    })
    await restored.restore()
    restored.syncNow()
    // Then restore did not append any second step/end or turn/end closers
    expect(log.ofType('step/end')).toHaveLength(1)
    expect(log.ofType('turn/end')).toHaveLength(1)
    expect(restored.ids()).toEqual([opened.sessionId])
    restored.dispose()
  })
  it('operator failing to append session title during open detaches closes data and closes spawned CLI handle', async () => {
    // Given a sessionData service whose log rejects session/title append
    const harness = new FakeHarnessRuntime(profileOf())
    let detachCalls = 0
    let dataClosed = 0
    const dataService = {
      create: async () => ({ flush: async () => undefined, close: async () => { dataClosed += 1 } }),
      open: async () => { throw new Error('unused open') },
    }
    const store = {
      prepare: () => ({ id: 'local-fail', seq: 1, append: (type: string) => { if (type === 'session/title') throw new Error('title append failed'); return { seq: 1 } } }),
      enter: () => { detachCalls += 1; return () => {} },
      announce: () => undefined,
    }
    const mirror = new NativeAgentMirror({
      harness: harness.face(),
      getService: (name: string) => name === 'sessionData' ? dataService : name === 'sessions' ? store : undefined,
      emit: () => undefined,
      dir: tempDir(),
      sweepMs: 0,
    })
    // When opening fails on the initial title append, Then resources are cleaned and no record remains
    await expect(mirror.open({ profile: profileOf(), title: 'Claude', baseCwd: '/work' })).rejects.toThrow('title append failed')
    expect(detachCalls).toBe(1)
    expect(dataClosed).toBe(1)
    expect(harness.closedSessions).toEqual(['hs-1'])
    expect(mirror.ids()).toEqual([])
    mirror.dispose()
  })

  it('user oversized composed prompt in foreground is refused before sending and clears the queue', async () => {
    // Given a mirror with a brief prefix whose sum with prompt exceeds cap
    const { mirror, harness, logOf } = setup()
    const opened = await mirror.open({ profile: profileOf(), title: 'agy', baseCwd: '/work', firstPromptPrefix: 'p'.repeat(120) })
    const oversized = 'x'.repeat(HARNESS_PROMPT_MAX_LENGTH - 30)
    // When prompting with an oversized composed body, Then prompt rejects and nothing is queued for later
    let failed = false
    try { await mirror.prompt({ localSessionId: opened.sessionId, text: oversized, requestId: 'req-1' }) } catch { failed = true }
    expect(failed).toBe(true)
    expect(harness.sent).toEqual([])
    expect(logOf(opened.sessionId).ofType('user/message')).toEqual([])
    expect(mirror.status(opened.sessionId).running).toBe(false)
    mirror.dispose()
  })

  it('operator discarding a mirror archives its cold log via workspaceRegistry and closes the harness CLI session', async () => {
    // Given an open mirror backed by stores recording archive and close calls
    const harness = new FakeHarnessRuntime(profileOf())
    const data = new FakeSessionDataService()
    const store = new FakeSessionStore()
    const archived: string[] = []
    const mirror = new NativeAgentMirror({
      harness: harness.face(),
      getService: (name: string) => name === 'sessionData' ? data : name === 'sessions' ? store : name === 'workspaceRegistry' ? { archiveSession: async (id: string) => { archived.push(id) } } : undefined,
      emit: () => undefined,
      dir: tempDir(),
      sweepMs: 0,
    })
    const opened = await mirror.open({ profile: profileOf(), title: 'Claude', baseCwd: '/work' })
    // When discarding the mirror, Then records, CLI and cold archive state are cleaned together
    await mirror.discard(opened.sessionId)
    expect(mirror.ids()).toEqual([])
    expect(archived).toEqual([opened.sessionId])
    expect(harness.closedSessions).toEqual(['hs-1'])
    mirror.dispose()
  })

  it('operator workspace session deletion removes only the deleted mirror and its registry row while cold release keeps it', async () => {
    // Given two open mirrors and deletion listeners bound on a real Cordis context
    const ctx = new Context()
    const { mirror, data, store, archiveCalls, dir } = setupDeletionHarness()
    const unbind = bindNativeMirrorDeletionEvents(ctx, mirror)
    try {
      const kept = await mirror.open({ profile: profileOf(), title: 'kept', baseCwd: '/work' })
      const gone = await mirror.open({ profile: profileOf(), title: 'gone', baseCwd: '/work' })
      expect(mirror.ids()).toEqual([kept.sessionId, gone.sessionId])
      expect(readPersistedMirrorIds(dir)).toEqual([kept.sessionId, gone.sessionId])

      // When a cold release summary lists the kept mirror and deletion announces one unknown id plus the gone mirror
      ctx.events.emit('api-session/added', { id: kept.sessionId, agentAvailable: false })
      await ctx.events.parallel('workspace/session-deleted', { sessionIds: ['local-not-a-mirror', gone.sessionId] })

      // Then only the deleted mirror leaves memory and disk and none of it is archived as a discard
      expect(mirror.ids()).toEqual([kept.sessionId])
      expect(mirror.isMirror(gone.sessionId)).toBe(false)
      expect(readPersistedMirrorIds(dir)).toEqual([kept.sessionId])
      expect(data.closedDataIds).toEqual([gone.sessionId])
      expect(archiveCalls).toEqual([])

      // And a restarted mirror instance restores only the surviving record
      const restartedStore = new FakeSessionStore()
      const restarted = new NativeAgentMirror({
        harness: new FakeHarnessRuntime(profileOf()).face(),
        getService: name => name === 'sessionData' ? data : name === 'sessions' ? restartedStore : undefined,
        emit: () => undefined,
        dir,
        now: () => NOW,
        sweepMs: 0,
      })
      try {
        await restarted.restore()
        expect(restarted.ids()).toEqual([kept.sessionId])
        expect(store.detached).toEqual([gone.sessionId])
      } finally {
        restarted.dispose()
      }

      // And after unbinding, a later removal event no longer reaches the mirror
      unbind()
      ctx.events.emit('api-session/removed', kept.sessionId)
      expect(mirror.isMirror(kept.sessionId)).toBe(true)
    } finally {
      unbind()
      mirror.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('operator api-session/removed drops the mirror immediately and closes stream, CLI, data and detach once', async () => {
    // Given an open mirror with an in-progress live stream on a real Cordis context
    const ctx = new Context()
    const { mirror, harness, data, emitted, archiveCalls, dir, detachCount } = setupDeletionHarness()
    const unbind = bindNativeMirrorDeletionEvents(ctx, mirror)
    try {
      const opened = await mirror.open({ profile: profileOf(), title: 'stream', baseCwd: '/work' })
      const localId = opened.sessionId
      await mirror.prompt({ localSessionId: localId, text: 'hi' })
      harness.appendDelta('hs-1', 'thought', 'partial')
      mirror.syncNow()
      expect(framesOf(emitted).some(frame => frame.type === 'start')).toBe(true)

      // When the session controller announces api-session/removed
      ctx.events.emit('api-session/removed', localId)

      // Then the mirror leaves memory and disk synchronously and backing resources settle once
      expect(mirror.ids()).toEqual([])
      expect(mirror.isMirror(localId)).toBe(false)
      expect(readPersistedMirrorIds(dir)).toEqual([])
      await vi.waitFor(() => {
        expect(data.closedDataIds).toEqual([localId])
      })
      expect(harness.closedSessions).toEqual(['hs-1'])
      expect(detachCount()).toBe(1)
      expect(archiveCalls).toEqual([])
      const endFrames = framesOf(emitted).filter(frame => frame.type === 'end')
      expect(endFrames).toHaveLength(1)
      expect(endFrames[0]).toMatchObject({ outcome: { kind: 'abandoned' } })
    } finally {
      unbind()
      mirror.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('operator receiving both deletion events in either order disposes and emits stream end only once', async () => {
    // Given two open mirrors each with a live stream and both host deletion listeners attached
    const ctx = new Context()
    const { mirror, harness, data, emitted, archiveCalls, dir, detachCount } = setupDeletionHarness()
    const unbind = bindNativeMirrorDeletionEvents(ctx, mirror)
    try {
      const first = await mirror.open({ profile: profileOf(), title: 'first', baseCwd: '/work' })
      await mirror.prompt({ localSessionId: first.sessionId, text: 'one' })
      harness.appendDelta('hs-1', 'thought', 'alpha')
      const second = await mirror.open({ profile: profileOf(), title: 'second', baseCwd: '/work' })
      await mirror.prompt({ localSessionId: second.sessionId, text: 'two' })
      harness.appendDelta('hs-2', 'thought', 'beta')
      mirror.syncNow()
      const statusEventsBeforeDelete = emitted.filter(item => item.event === 'api-session/status').length

      // When removed precedes workspace deletion for the first and follows it for the second, repeated again
      ctx.events.emit('api-session/removed', first.sessionId)
      await ctx.events.parallel('workspace/session-deleted', { sessionIds: [first.sessionId] })
      await ctx.events.parallel('workspace/session-deleted', { sessionIds: [second.sessionId] })
      ctx.events.emit('api-session/removed', second.sessionId)
      await mirror.removeDeletedSessions([first.sessionId, second.sessionId])
      await mirror.discard(first.sessionId)
      mirror.dispose()

      // Then every per-record teardown, CLI close, detach and stream-end frame ran exactly once
      expect(mirror.ids()).toEqual([])
      expect(readPersistedMirrorIds(dir)).toEqual([])
      expect(data.closedDataIds).toEqual([first.sessionId, second.sessionId])
      expect(harness.closedSessions).toEqual(['hs-1', 'hs-2'])
      expect(detachCount()).toBe(2)
      expect(archiveCalls).toEqual([])
      const abandonedEnds = framesOf(emitted).filter(frame => frame.type === 'end' && (frame.outcome as { kind?: unknown } | undefined)?.kind === 'abandoned')
      expect(abandonedEnds).toHaveLength(2)
      expect(emitted.filter(item => item.event === 'api-session/status')).toHaveLength(statusEventsBeforeDelete)
    } finally {
      unbind()
      mirror.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('operator deleting a mirror cancels its pending sync timer so queued transcript entries never flush into it', async () => {
    // Given a mirror with a pending debounced sync and an unsynced transcript entry under fake timers
    vi.useFakeTimers()
    try {
      const { mirror, harness, data, changeListeners, dir, detachCount } = setupDeletionHarness({ syncDebounceMs: 50 })
      const opened = await mirror.open({ profile: profileOf(), title: 'timed', baseCwd: '/work' })
      const localId = opened.sessionId
      harness.appendDelta('hs-1', 'assistant', 'not yet synced')
      harness.endTurn('hs-1')
      for (const listener of changeListeners) listener('hs-1')
      const eventsBeforeDelete = data.logs.get(localId)?.events.length ?? -1

      // When the session is deleted before the debounce or sweep fires and time advances well past both
      await mirror.removeDeletedSessions([localId])
      vi.advanceTimersByTime(10_000)

      // Then no sync timer or sweep appended to the deleted session and teardown still happened once
      expect(data.logs.get(localId)?.events.length).toBe(eventsBeforeDelete)
      expect(data.closedDataIds).toEqual([localId])
      expect(harness.closedSessions).toEqual(['hs-1'])
      expect(detachCount()).toBe(1)
      expect(readPersistedMirrorIds(dir)).toEqual([])
      mirror.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
