import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RemoteSessionMirror } from '../src/remote-projects/mirror.ts'
import type { RemoteProjectsManager } from '../src/remote-projects/manager.ts'

interface RawEvent {
  type: string
  seq: number
  time: number
  data: unknown
  surfaceOp?: unknown
  sourceEventSeqs?: unknown
  ignorable?: true
}

interface RawLog {
  header: Record<string, unknown>
  events: RawEvent[]
  fileVersion: string
}

function rawEvent(type: string, seq: number, data: unknown, extra: Partial<RawEvent> = {}): RawEvent {
  return { type, seq, time: 1_700_000_000_000 + seq, data, ...extra }
}

function userData(id: string, text: string): Record<string, unknown> {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

function makeLog(header: Record<string, unknown>, events: RawEvent[]): RawLog {
  return { header: { type: 'session', version: 4, ...header }, events, fileVersion: 'v1' }
}

class FakeManager {
  logs = new Map<string, RawLog>()
  turnCalls: Array<Record<string, unknown>> = []
  cancelledRuns: string[] = []
  cancelledSessions: Array<{ alias: string; sessionId: string }> = []
  promptEvent?: { alias: string; sessionId: string; prompt: string; requestId: string }
  failPrompt?: string

  setLog(alias: string, sessionId: string, log: RawLog): void {
    this.logs.set(`${alias}\0${sessionId}`, log)
  }

  bump(alias: string, sessionId: string): void {
    const log = this.logs.get(`${alias}\0${sessionId}`)!
    log.fileVersion = `${log.fileVersion}+`
  }

  async readSessionRawMirror(alias: string, sessionId: string, options: { previousFileVersion?: string; afterSeq?: number } = {}) {
    const log = this.logs.get(`${alias}\0${sessionId}`)
    if (log === undefined) throw new Error(`remote session not found: ${sessionId}`)
    if (options.previousFileVersion !== undefined && options.previousFileVersion === log.fileVersion && options.afterSeq !== undefined) {
      return { unchanged: true, fileVersion: log.fileVersion }
    }
    const afterSeq = options.afterSeq ?? -1
    return {
      unchanged: false,
      fileVersion: log.fileVersion,
      headerLine: JSON.stringify(log.header),
      eventLines: log.events.filter(event => event.seq > afterSeq).map(event => JSON.stringify(event)),
    }
  }

  runRemoteTurn(params: Record<string, unknown>, send: (frame: Record<string, unknown>) => void): Promise<void> {
    this.turnCalls.push(params)
    if (this.failPrompt !== undefined) {
      send({ type: 'error', requestId: params.requestId, error: this.failPrompt })
      return Promise.resolve()
    }
    send({ type: 'turn_started', requestId: params.requestId, runId: 'run-1', alias: params.alias, cwd: params.cwd, sessionId: params.sessionId })
    const pending = this.promptEvent
    if (pending !== undefined) {
      const log = this.logs.get(`${pending.alias}\0${pending.sessionId}`)!
      const seq = log.events.length
      log.events.push(rawEvent('user/message', seq, {
        content: [{ type: 'text', text: pending.prompt }],
        source: { kind: 'user' },
        role: 'user',
        id: `message-${seq}`,
      }, { surfaceOp: 'append' }))
      log.fileVersion = `${log.fileVersion}-prompt`
      this.promptEvent = undefined
    }
    return Promise.resolve()
  }

  cancelTurn(runId: string): boolean {
    this.cancelledRuns.push(runId)
    return true
  }

  async cancelRemoteSession(alias: string, sessionId: string): Promise<void> {
    this.cancelledSessions.push({ alias, sessionId })
  }

  subagentPromptCalls: Array<Record<string, unknown>> = []
  subagentInterruptCalls: string[] = []

  async promptRemoteSubagent(params: Record<string, unknown>): Promise<void> {
    this.subagentPromptCalls.push(params)
  }

  async interruptRemoteSubagent(_alias: string, childSessionId: string): Promise<void> {
    this.subagentInterruptCalls.push(childSessionId)
  }
}

interface FakeEvent {
  type: string
  seq: number
  time: number
  data: unknown
  surfaceOp?: unknown
  sourceEventSeqs?: unknown
}

class FakeData {
  header: Record<string, unknown>
  events: FakeEvent[]
  flushed = false
  closed = false
  constructor(header: Record<string, unknown>, events: FakeEvent[]) {
    this.header = header
    this.events = events
  }
  async flush(): Promise<void> { this.flushed = true }
  async close(): Promise<void> { this.closed = true }
}

class FakeSession {
  readonly id: string = ''
  readonly header: Record<string, unknown> = {}
  readonly log: FakeEvent[] = []
  detachCount = 0
  announced = false
  constructor(data: FakeData) {
    this.id = String(data.header.id)
    this.header = data.header
    this.log = data.events
  }
  get seq(): number { return this.log.length }
  append(type: string, data: unknown, opts?: { surfaceOp?: unknown; sourceEventSeqs?: unknown }): FakeEvent {
    const inputs = typeof type === 'string'
      ? [[type, data, opts] as const]
      : (type as unknown as ReadonlyArray<readonly [string, unknown, { surfaceOp?: unknown; sourceEventSeqs?: unknown }?]>)
    const appended: FakeEvent[] = []
    for (const [itemType, itemData, itemOpts] of inputs) {
      const event: FakeEvent = { type: itemType, seq: this.log.length, time: 1_700_000_100_000 + this.log.length, data: itemData }
      if (itemOpts?.surfaceOp !== undefined) event.surfaceOp = itemOpts.surfaceOp
      if (itemOpts?.sourceEventSeqs !== undefined) event.sourceEventSeqs = itemOpts.sourceEventSeqs
      this.log.push(event)
      appended.push(event)
    }
    return (typeof type === 'string' ? appended[0] : appended) as FakeEvent
  }
}

class FakeHost {
  readonly persisted = new Map<string, FakeData>()
  readonly live = new Map<string, FakeSession>()
  readonly created: FakeData[] = []
  readonly handlers = new Map<string, Set<(...args: unknown[]) => unknown>>()
  readonly sessionData = {
    create: async (header: Record<string, unknown>, options: { seed?: readonly RawEvent[] } = {}): Promise<FakeData> => {
      const data = new FakeData(header, (options.seed ?? []).map(event => ({ ...event })))
      this.persisted.set(String(header.id), data)
      this.created.push(data)
      return data
    },
    open: async (id: string, _options: { mode: 'write' }): Promise<FakeData> => {
      const data = this.persisted.get(id)
      if (data === undefined) throw new Error('not found')
      return data
    },
  }
  readonly sessions = {
    prepare: (data: FakeData, options: { mode: 'create' | 'restore' }): FakeSession => {
      if ((options.mode === 'restore' || data.events.length > 0) && data.events.at(-1)?.type !== 'session/end-seed') {
        data.events.push({ type: 'session/end-seed', seq: data.events.length, time: Date.now(), data: {} })
      }
      return new FakeSession(data)
    },
    enter: (session: FakeSession): (() => void) => {
      this.live.set(session.id, session)
      return () => {
        session.detachCount += 1
        if (this.live.get(session.id) === session) this.live.delete(session.id)
      }
    },
    announce: (session: FakeSession): void => { session.announced = true },
  }
  ctx = {
    get: (name: string): unknown => {
      if (name === 'sessionData') return this.sessionData
      if (name === 'sessions') return this.sessions
      return undefined
    },
    on: (name: string, listener: (...args: unknown[]) => unknown): (() => void) => {
      let set = this.handlers.get(name)
      if (set === undefined) {
        set = new Set()
        this.handlers.set(name, set)
      }
      set.add(listener)
      return () => { set.delete(listener) }
    },
    emit: (name: string, ...args: unknown[]): void => {
      this.dispatch(name, ...args)
    },
    logger: { warn: (): void => {} },
  }

  dispatch(name: string, ...args: unknown[]): void {
    for (const listener of [...(this.handlers.get(name) ?? [])]) listener(...args)
  }

  handlerCount(name: string): number {
    return this.handlers.get(name)?.size ?? 0
  }
}

function makeMirror(manager: FakeManager, host: FakeHost, registryPath: string, acceptTimeoutMs?: number): RemoteSessionMirror {
  return new RemoteSessionMirror({
    manager: manager as unknown as RemoteProjectsManager,
    ctx: host.ctx,
    pollMs: 0,
    registryPath,
    ...(acceptTimeoutMs !== undefined ? { acceptTimeoutMs } : {}),
  })
}

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-mirror-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('remote session native mirror', () => {
  it('operator opening a remote session gets a live local session with mirrored subagent children', async () => {
    // Given a remote host with a parent session catalog and a child session
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    manager.setLog('mac', 'session-parent', makeLog({ id: 'session-parent', createdAt: 1, cwd: '/Users/zcl/app', isSeeded: false, delegationDepth: 0, agentPreset: 'liangshen' }, [
      rawEvent('turn/start', 0, { turn: 1 }),
      rawEvent('user/message', 1, { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' }, role: 'user', id: 'm-1' }, { surfaceOp: 'append' }),
      rawEvent('subagent/catalog', 2, { version: 3, childId: 'child-1', childCreatedAt: 1, mode: 'continuable', label: 'worker', name: 'worker' }),
      rawEvent('session/title', 3, { title: 'Remote build' }),
    ]))
    manager.setLog('mac', 'child-1', makeLog({ id: 'child-1', createdAt: 2, cwd: '/Users/zcl/app', parentSession: 'session-parent', isSeeded: false, origin: 'subagent', delegationDepth: 1 }, [
      rawEvent('turn/start', 0, { turn: 1 }),
      rawEvent('assistant/message', 1, { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }, { surfaceOp: 'append' }),
    ]))
    const mirror = makeMirror(manager, host, registryPath)
    try {
      // When the operator opens the remote parent session
      const result = await mirror.openMirror('mac', 'session-parent')
      const childLocalId = mirror.localIdForRemote('mac', 'child-1')!
      // Then both parent and child exist as live local sessions
      expect(result.sessionId).toMatch(/^session-parent-[0-9a-f]{8}$/)
      expect(mirror.localIdForRemote('mac', 'session-parent')).toBe(result.sessionId)
      expect(result.title).toBe('Remote build')
      expect(result.mirrorSessionIds).toEqual(expect.arrayContaining([result.sessionId, childLocalId]))
      expect(host.live.has(result.sessionId)).toBe(true)
      expect(childLocalId).toMatch(/^child-1-[0-9a-f]{8}$/)
      expect(host.live.has(childLocalId)).toBe(true)
      expect(host.persisted.get(childLocalId)?.header).toMatchObject({ origin: 'subagent', parentSession: result.sessionId, delegationDepth: 1 })
      expect(host.live.get(result.sessionId)?.announced).toBe(true)
      expect(host.live.get(result.sessionId)?.log.map(event => event.type)).toEqual(['turn/start', 'user/message', 'subagent/catalog', 'session/title'])
    } finally {
      mirror.dispose()
    }
  })

  it('operator watching a live remote session gets new events appended with remapped seq refs and skipped ignorable records', async () => {
    // Given a mirrored session with one ignorable plugin record and one referenced tool result arriving later
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    const log = makeLog({ id: 'session-live', createdAt: 1, cwd: '/Users/zcl/app', isSeeded: false, delegationDepth: 0 }, [
      rawEvent('turn/start', 0, { turn: 1 }),
      rawEvent('user/message', 1, { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' }, role: 'user', id: 'm-1' }, { surfaceOp: 'append' }),
    ])
    manager.setLog('mac', 'session-live', log)
    const mirror = makeMirror(manager, host, registryPath)
    try {
      const opened = await mirror.openMirror('mac', 'session-live')
      log.events.push(
        rawEvent('plugin:other/ignored', 2, { skipped: true }, { ignorable: true }),
        rawEvent('tool/result', 3, { turn: 1, step: 1, message: { role: 'tool', content: [] } }, { surfaceOp: 'append', sourceEventSeqs: [1] }),
      )
      manager.bump('mac', 'session-live')
      // When the mirror polls the changed remote log
      await mirror.syncNow()
      const live = host.live.get(opened.sessionId)!
      // Then only the tool result is appended without an injected seed marker and with its source seq remapped
      const appended = live.log.slice(2)
      expect(appended.map(event => event.type)).toEqual(['tool/result'])
      expect(appended[0]?.seq).toBe(2)
      expect(appended[0]?.sourceEventSeqs).toEqual([1])
    } finally {
      mirror.dispose()
    }
  })

  it('operator sending a prompt through the native mirror forwards requestId and model options and injects the rpcId into a fallback log', async () => {
    // Given a mirrored session with recorded model and permission options
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    manager.setLog('mac', 'session-chat', makeLog({ id: 'session-chat', createdAt: 1, cwd: '/Users/zcl/app', isSeeded: false, delegationDepth: 0, agentPreset: 'liangshen' }, [
      rawEvent('model/selection', 0, { provider: 'deepseek', model: 'deepseek-flash' }),
      rawEvent('permission/preset', 1, { preset: 'workspace-write' }),
      rawEvent('turn/start', 2, { turn: 1 }),
      rawEvent('user/message', 3, { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' }, role: 'user', id: 'm-1' }, { surfaceOp: 'append' }),
    ]))
    const mirror = makeMirror(manager, host, registryPath)
    try {
      const opened = await mirror.openMirror('mac', 'session-chat')
      manager.promptEvent = { alias: 'mac', sessionId: 'session-chat', prompt: 'next step', requestId: 'req-local-1' }
      // When the operator sends a native mirror prompt
      const result = await mirror.promptMirror(opened.sessionId, {
        requestId: 'req-local-1',
        mode: 'queue',
        content: [{ type: 'text', text: 'next step' }],
      })
      expect(result).toEqual({ accepted: true })
      expect(manager.turnCalls.at(-1)).toMatchObject({
        requestId: 'req-local-1',
        alias: 'mac',
        cwd: '/Users/zcl/app',
        sessionId: 'session-chat',
        prompt: 'next step',
        mode: 'queue',
        provider: 'deepseek',
        model: 'deepseek-flash',
        permissionMode: 'workspace-write',
        agentPreset: 'liangshen',
      })
      // Then the remote turn receives the requestId and the fallback user message gets the matching rpcId
      await mirror.syncNow()
      const live = host.live.get(opened.sessionId)!
      const promptEvent = live.log.find(event => event.type === 'user/message' && event.seq > 3)
      expect(promptEvent?.data).toMatchObject({ source: { kind: 'user', rpcId: 'req-local-1' }, content: [{ type: 'text', text: 'next step' }] })
      const cancelled = await mirror.cancelMirror(opened.sessionId)
      expect(cancelled).toEqual({ accepted: true })
      expect(manager.cancelledRuns).toEqual(['run-1'])
    } finally {
      mirror.dispose()
    }
  })

  it('operator sending uploaded images through the native mirror forwards receipt ids for mixed and image-only prompts', async () => {
    // Given a mirrored parent session
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    manager.setLog('mac', 'session-images', makeLog({ id: 'session-images', createdAt: 1, cwd: '/Users/zcl/app', isSeeded: false, delegationDepth: 0 }, []))
    const mirror = makeMirror(manager, host, registryPath)
    try {
      const opened = await mirror.openMirror('mac', 'session-images')
      // When the operator sends text plus an uploaded image and then an image-only prompt
      await mirror.promptMirror(opened.sessionId, {
        requestId: 'req-mixed',
        content: [{ type: 'text', text: 'inspect this' }, { type: 'file', receiptId: 'pimg-mixed' }],
      })
      await mirror.promptMirror(opened.sessionId, {
        requestId: 'req-image-only',
        content: [{ type: 'file', receiptId: 'pimg-only' }],
      })
      // Then both prompts use the existing remote image turn contract without requiring text
      expect(manager.turnCalls[0]).toMatchObject({ requestId: 'req-mixed', prompt: 'inspect this', images: ['pimg-mixed'] })
      expect(manager.turnCalls[1]).toMatchObject({ requestId: 'req-image-only', prompt: '', images: ['pimg-only'] })
    } finally {
      mirror.dispose()
    }
  })

  it('operator sending an inline image or failed mirror prompt sees a clear rejection', async () => {
    // Given a mirrored session whose Host will refuse the prompt
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    manager.setLog('mac', 'session-reject', makeLog({ id: 'session-reject', createdAt: 1, cwd: '/Users/zcl/app', isSeeded: false, delegationDepth: 0 }, [
      rawEvent('turn/start', 0, { turn: 1 }),
    ]))
    const mirror = makeMirror(manager, host, registryPath)
    try {
      const opened = await mirror.openMirror('mac', 'session-reject')
      // When the operator sends an inline image prompt or the Host fails
      // Then the mirror rejects with a clear message
      await expect(mirror.promptMirror(opened.sessionId, { requestId: 'req-1', content: [{ type: 'image', attachmentId: 'sha256:x' }] })).rejects.toThrow(/text content/)
      manager.failPrompt = 'remote DSH host is not running'
      await expect(mirror.promptMirror(opened.sessionId, { requestId: 'req-2', content: [{ type: 'text', text: 'hi' }] })).rejects.toThrow('remote DSH host is not running')
    } finally {
      mirror.dispose()
    }
  })

  it('operator reopening a mirrored session after restart reattaches the persisted local log and continues syncing', async () => {
    // Given a mirrored session whose local log was persisted before a Host restart
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    const log = makeLog({ id: 'session-restart', createdAt: 1, cwd: '/Users/zcl/app', isSeeded: false, delegationDepth: 0 }, [
      rawEvent('turn/start', 0, { turn: 1 }),
      rawEvent('user/message', 1, { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' }, role: 'user', id: 'm-1' }, { surfaceOp: 'append' }),
    ])
    manager.setLog('mac', 'session-restart', log)
    const first = makeMirror(manager, host, registryPath)
    const openedFirst = await first.openMirror('mac', 'session-restart')
    first.dispose()
    const second = makeMirror(manager, host, registryPath)
    try {
      // When the operator reopens the session and the remote log grows
      const reopened = await second.openMirror('mac', 'session-restart')
      log.events.push(rawEvent('tool/result', 2, { turn: 1, step: 1, message: { role: 'tool', content: [] } }, { surfaceOp: 'append', sourceEventSeqs: [1] }))
      manager.bump('mac', 'session-restart')
      // Then the reattached session continues from its previous cut under the persisted local id
      await second.syncNow()
      const live = host.live.get(reopened.sessionId)!
      expect(reopened.sessionId).toBe(openedFirst.sessionId)
      const appended = live.log.at(-1)
      expect(appended?.type).toBe('tool/result')
      expect(appended?.sourceEventSeqs).toEqual([1])
    } finally {
      second.dispose()
    }
  })

  it('operator starting a new mirrored remote session creates a local shell and sends the first prompt with freshSession', async () => {
    // Given a mirror with no remote log yet
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    const mirror = makeMirror(manager, host, registryPath)
    try {
      // When the operator creates a new mirrored remote session and sends its first prompt
      const created = await mirror.createMirror({
        alias: 'mac',
        cwd: '/Users/zcl/app',
        agentPreset: 'liangshen',
        provider: 'deepseek',
        model: 'deepseek-flash',
        permissionMode: 'workspace-write',
      })
      expect(created.sessionId).toMatch(/^session-/)
      const live = host.live.get(created.sessionId)!
      expect(live.log.map(event => event.type)).toEqual([])
      manager.setLog('mac', created.sessionId, makeLog({ id: created.sessionId, createdAt: 1, cwd: '/Users/zcl/app', isSeeded: false, delegationDepth: 0, agentPreset: 'liangshen' }, []))
      manager.promptEvent = { alias: 'mac', sessionId: created.sessionId, prompt: 'hello', requestId: 'req-first' }
      await mirror.promptMirror(created.sessionId, { requestId: 'req-first', mode: 'queue', content: [{ type: 'text', text: 'hello' }] })
      expect(manager.turnCalls.at(-1)).toMatchObject({
        requestId: 'req-first',
        alias: 'mac',
        cwd: '/Users/zcl/app',
        sessionId: created.sessionId,
        prompt: 'hello',
        freshSession: true,
        provider: 'deepseek',
        model: 'deepseek-flash',
        permissionMode: 'workspace-write',
        agentPreset: 'liangshen',
      })
      // Then the first prompt is sent with freshSession and the durable message carries the local rpcId
      await mirror.syncNow()
      const promptEvent = live.log.find(event => event.type === 'user/message')
      expect(promptEvent?.seq).toBe(0)
      expect(promptEvent?.data).toMatchObject({ source: { kind: 'user', rpcId: 'req-first' } })
      manager.promptEvent = { alias: 'mac', sessionId: created.sessionId, prompt: 'again', requestId: 'req-second' }
      await mirror.promptMirror(created.sessionId, { requestId: 'req-second', mode: 'queue', content: [{ type: 'text', text: 'again' }] })
      expect(manager.turnCalls.at(-1)?.freshSession).toBeUndefined()
    } finally {
      mirror.dispose()
    }
  })

  it('operator whose prompt admission times out clears the request and ignores late acceptance', async () => {
    // Given a remote turn that never admits the prompt before the bounded timeout
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    manager.setLog('mac', 'session-timeout', makeLog({ id: 'session-timeout', createdAt: 1, cwd: '/Users/zcl/app', isSeeded: false, delegationDepth: 0 }, []))
    let lateFrame: ((frame: Record<string, unknown>) => void) | undefined
    manager.runRemoteTurn = (params, send) => {
      manager.turnCalls.push(params)
      lateFrame = send
      if (typeof params.onRunId === 'function') params.onRunId('run-timeout')
      return new Promise<void>(() => {})
    }
    const mirror = makeMirror(manager, host, registryPath, 5)
    try {
      const opened = await mirror.openMirror('mac', 'session-timeout')
      // When admission expires and a stale acceptance arrives afterwards
      await expect(mirror.promptMirror(opened.sessionId, {
        requestId: 'req-timeout',
        content: [{ type: 'file', receiptId: 'pimg-timeout' }],
      })).rejects.toThrow('remote prompt was not accepted in time')
      const entry = (mirror as unknown as { entries: Map<string, { pendingPrompt?: unknown; activeRunId?: string; running: boolean }> }).entries.get(opened.sessionId)!
      lateFrame?.({ type: 'turn_started', runId: 'run-timeout', requestId: 'req-timeout' })
      // Then the expired request is cleared and the late frame cannot restart or consume the attempt
      expect(entry.pendingPrompt).toBeUndefined()
      expect(manager.cancelledRuns).toContain('run-timeout')
      expect(entry.activeRunId).toBeUndefined()
      expect(entry.running).toBe(false)
    } finally {
      mirror.dispose()
    }
  })

  it('operator prompting or stopping a mirrored subagent uses the remote host subagent service', async () => {
    // Given a parent session with a continuable child mirror
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    manager.setLog('mac', 'session-parent-2', makeLog({ id: 'session-parent-2', createdAt: 1, cwd: '/Users/zcl/app', isSeeded: false, delegationDepth: 0 }, [
      rawEvent('subagent/catalog', 0, { version: 3, childId: 'child-2', childCreatedAt: 1, mode: 'continuable', label: 'worker', name: 'worker' }),
    ]))
    manager.setLog('mac', 'child-2', makeLog({ id: 'child-2', createdAt: 2, cwd: '/Users/zcl/app', parentSession: 'session-parent-2', isSeeded: false, origin: 'subagent', delegationDepth: 1 }, [
      rawEvent('turn/start', 0, { turn: 1 }),
    ]))
    const mirror = makeMirror(manager, host, registryPath)
    try {
      await mirror.openMirror('mac', 'session-parent-2')
      const childLocalId = mirror.localIdForRemote('mac', 'child-2')!
      // When the operator prompts and then stops the mirrored child
      expect(childLocalId).toMatch(/^child-2-[0-9a-f]{8}$/)
      await mirror.promptMirror(childLocalId, { requestId: 'req-child', mode: 'steer', content: [{ type: 'text', text: 'keep going' }] })
      expect(manager.subagentPromptCalls.at(-1)).toMatchObject({
        alias: 'mac',
        requestId: 'req-child',
        childSessionId: 'child-2',
        delivery: 'steer',
        prompt: 'keep going',
      })
      // Then both operations target the remote host subagent service
      await mirror.cancelMirror(childLocalId)
      expect(manager.subagentInterruptCalls).toEqual(['child-2'])
    } finally {
      mirror.dispose()
    }
  })

  it('operator whose parent sync fails after creating a child still persists the child mirror registry entry', async () => {
    // Given an open parent mirror and a later batch that creates a child before encountering an event gap
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    const parentLog = makeLog({ id: 'session-parent-gap', createdAt: 1, cwd: '/Users/zcl/app', isSeeded: false, delegationDepth: 0 }, [])
    manager.setLog('mac', 'session-parent-gap', parentLog)
    manager.setLog('mac', 'child-after-gap', makeLog({ id: 'child-after-gap', createdAt: 2, cwd: '/Users/zcl/app', parentSession: 'session-parent-gap', isSeeded: false, origin: 'subagent', delegationDepth: 1 }, []))
    const mirror = makeMirror(manager, host, registryPath)
    try {
      const opened = await mirror.openMirror('mac', 'session-parent-gap')
      parentLog.events.push(
        rawEvent('subagent/catalog', 0, { version: 3, childId: 'child-after-gap', childCreatedAt: 2, mode: 'continuable', label: 'worker', name: 'worker' }),
        rawEvent('session/title', 2, { title: 'gap' }),
      )
      manager.bump('mac', 'session-parent-gap')

      // When the child is created but the parent append fails
      await mirror.syncNow()
      const childLocalId = mirror.localIdForRemote('mac', 'child-after-gap')

      // Then the on-disk registry still excludes the child from later remote aggregation
      expect(childLocalId).toMatch(/^child-after-gap-[0-9a-f]{8}$/)
      expect(mirror.errorFor(opened.sessionId)).toMatch(/event gap/)
      const persisted = JSON.parse(readFileSync(registryPath, 'utf8')) as { sessions: Record<string, unknown> }
      expect(Object.keys(persisted.sessions)).toContain(childLocalId)
    } finally {
      mirror.dispose()
    }
  })

  it('operator opening a compacted remote session after skipped ignorable records maps compaction seq references locally', async () => {
    // Given a remote log where ignorable plugin records shift seqs before a compaction and a prune
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    manager.setLog('server', 'session-compacted', makeLog({ id: 'session-compacted', createdAt: 1, cwd: '/srv/app', isSeeded: false, delegationDepth: 0 }, [
      rawEvent('turn/start', 0, { turn: 1 }),
      rawEvent('user/message', 1, userData('m-1', 'first'), { surfaceOp: 'append' }),
      rawEvent('plugin:timeline/ignored', 2, { skipped: true }, { ignorable: true }),
      rawEvent('user/message', 3, userData('m-3', 'second'), { surfaceOp: 'append' }),
      rawEvent('plugin:timeline/ignored', 4, { skipped: true }, { ignorable: true }),
      rawEvent('compaction/summary', 5, {
        compactionId: 'compaction-1',
        summary: [{ type: 'text', text: 'first two turns' }],
        shadowedRange: { start: 1, end: 3 },
        shadowedSeqs: [1, 3],
        omittedSeqs: [3],
        shadowedTokenCount: 120,
        provider: 'deepseek',
        model: 'deepseek-chat',
      }),
      rawEvent('user/message', 6, userData('checkpoint', 'summary'), { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 }, sourceEventSeqs: [1, 3] }),
      rawEvent('tool/result', 7, { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'tool output' }] } }, { surfaceOp: 'append' }),
      rawEvent('plugin:timeline/ignored', 8, { skipped: true }, { ignorable: true }),
      rawEvent('compaction/prune', 9, { shadowedRange: { start: 7, end: 7 }, shadowedSeqs: [7], shadowedTokenCount: 42 }),
      rawEvent('tool/result', 10, { turn: 1, step: 1, message: { role: 'tool', content: [] } }, { surfaceOp: { op: 'replace', startSeq: 7, endSeq: 7 }, sourceEventSeqs: [7] }),
    ]))
    const mirror = makeMirror(manager, host, registryPath)
    try {
      // When the operator opens the already-compacted remote session
      const opened = await mirror.openMirror('server', 'session-compacted')
      const live = host.live.get(opened.sessionId)!
      // Then every compaction seq reference matches the local log while the surface replacement still lines up
      expect(live.log.map(event => event.type)).toEqual([
        'turn/start', 'user/message', 'user/message', 'compaction/summary', 'user/message', 'tool/result', 'compaction/prune', 'tool/result',
      ])
      const summary = live.log.find(event => event.type === 'compaction/summary')!
      expect(summary.seq).toBe(3)
      expect(summary.data).toMatchObject({
        compactionId: 'compaction-1',
        shadowedRange: { start: 1, end: 2 },
        shadowedSeqs: [1, 2],
        omittedSeqs: [2],
        shadowedTokenCount: 120,
        provider: 'deepseek',
        model: 'deepseek-chat',
      })
      const checkpoint = live.log.find(event => event.seq === 4)!
      expect(checkpoint.surfaceOp).toEqual({ op: 'replace', startSeq: 1, endSeq: 2 })
      expect(checkpoint.sourceEventSeqs).toEqual([1, 2])
      const prune = live.log.find(event => event.type === 'compaction/prune')!
      expect(prune.seq).toBe(6)
      expect(prune.data).toMatchObject({ shadowedRange: { start: 5, end: 5 }, shadowedSeqs: [5], shadowedTokenCount: 42 })
      const replacement = live.log.find(event => event.seq === 7)!
      expect(replacement.surfaceOp).toEqual({ op: 'replace', startSeq: 5, endSeq: 5 })
      expect(replacement.sourceEventSeqs).toEqual([5])
    } finally {
      mirror.dispose()
    }
  })

  it('operator syncing compaction events after skipped live records keeps compaction ranges mapped to local seqs', async () => {
    // Given an open mirror with one skipped ignorable record after its seed
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    const log = makeLog({ id: 'session-live-compact', createdAt: 1, cwd: '/srv/app', isSeeded: false, delegationDepth: 0 }, [
      rawEvent('turn/start', 0, { turn: 1 }),
      rawEvent('user/message', 1, userData('m-1', 'hello'), { surfaceOp: 'append' }),
      rawEvent('plugin:timeline/ignored', 2, { skipped: true }, { ignorable: true }),
    ])
    manager.setLog('server', 'session-live-compact', log)
    const mirror = makeMirror(manager, host, registryPath)
    try {
      const opened = await mirror.openMirror('server', 'session-live-compact')
      // When the remote log later appends a summary, replacement, skipped record and prune
      log.events.push(
        rawEvent('compaction/summary', 3, {
          compactionId: 'compaction-2',
          summary: [{ type: 'text', text: 'compacted' }],
          shadowedRange: { start: 1, end: 1 },
          shadowedSeqs: [1],
          omittedSeqs: [1],
          shadowedTokenCount: 12,
          provider: 'deepseek',
          model: 'deepseek-chat',
        }),
        rawEvent('user/message', 4, userData('checkpoint', 'compacted'), { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1] }),
        rawEvent('plugin:timeline/ignored', 5, { skipped: true }, { ignorable: true }),
        rawEvent('compaction/prune', 6, { shadowedRange: { start: 4, end: 4 }, shadowedSeqs: [4], shadowedTokenCount: 7 }),
        rawEvent('tool/result', 7, { turn: 1, step: 1, message: { role: 'tool', content: [] } }, { surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 }, sourceEventSeqs: [4] }),
      )
      manager.bump('server', 'session-live-compact')
      await mirror.syncNow()
      const live = host.live.get(opened.sessionId)!
      // Then the incremental batch remaps compaction ranges through the persisted remote-to-local map
      const summary = live.log.find(event => event.type === 'compaction/summary')!
      expect(summary.seq).toBe(2)
      expect(summary.data).toMatchObject({ shadowedRange: { start: 1, end: 1 }, shadowedSeqs: [1], omittedSeqs: [1] })
      const prune = live.log.find(event => event.type === 'compaction/prune')!
      expect(prune.seq).toBe(4)
      expect(prune.data).toMatchObject({ shadowedRange: { start: 3, end: 3 }, shadowedSeqs: [3] })
      const replacement = live.log.find(event => event.seq === 5)!
      expect(replacement.surfaceOp).toEqual({ op: 'replace', startSeq: 3, endSeq: 3 })
      expect(replacement.sourceEventSeqs).toEqual([3])
    } finally {
      mirror.dispose()
    }
  })

})

describe('remote session mirror deletion cleanup and catalog data plane', () => {
  function seedTwoParentsWithChildren(manager: FakeManager): void {
    manager.setLog('mac', 'parent-a', makeLog({ id: 'parent-a', createdAt: 1, cwd: '/Users/zcl/app', isSeeded: false, delegationDepth: 0 }, [
      rawEvent('subagent/catalog', 0, { version: 3, childId: 'child-a', childCreatedAt: 2, mode: 'continuable', label: 'worker', name: 'worker' }),
      rawEvent('subagent/catalog', 1, { version: 3, childId: 'ext-a', childCreatedAt: 3, mode: 'external', label: 'ext' }),
    ]))
    manager.setLog('mac', 'child-a', makeLog({ id: 'child-a', createdAt: 2, cwd: '/Users/zcl/app', parentSession: 'parent-a', isSeeded: false, origin: 'subagent', delegationDepth: 1 }, []))
    manager.setLog('mac', 'parent-b', makeLog({ id: 'parent-b', createdAt: 4, cwd: '/Users/zcl/other', isSeeded: false, delegationDepth: 0 }, []))
  }

  it('operator sees workspace/session-deleted remove mirror and child mappings, detach live sessions, persist cleanup, and stay idempotent', async () => {
    // Given two mirrored remote parents where the first has a mirrored child and external catalog entry
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    seedTwoParentsWithChildren(manager)
    const mirror = makeMirror(manager, host, registryPath)
    try {
      const first = await mirror.openMirror('mac', 'parent-a')
      const second = await mirror.openMirror('mac', 'parent-b')
      const childLocalId = mirror.localIdForRemote('mac', 'child-a')!
      expect(host.handlerCount('workspace/session-deleted')).toBe(1)
      expect(host.handlerCount('api-session/removed')).toBe(1)
      expect(mirror.parentMap()).toEqual({ [childLocalId]: first.sessionId })

      // When a host deletion event removes the first local parent only
      host.dispatch('workspace/session-deleted', { sessionIds: [first.sessionId, 'local-non-mirror-id'] })

      // Then both parent and its local child mirror records and mappings are gone while the second parent stays
      expect(mirror.localIdForRemote('mac', 'parent-a')).toBeUndefined()
      expect(mirror.localIdForRemote('mac', 'child-a')).toBeUndefined()
      expect(mirror.localIdForRemote('mac', 'parent-b')).toBe(second.sessionId)
      expect(mirror.sessionIds()).toEqual([second.sessionId])
      expect(mirror.targets()).toEqual([{ localId: second.sessionId, alias: 'mac', remoteId: 'parent-b' }])
      expect(mirror.parentMap()).toEqual({})
      expect(mirror.modeMap()).toEqual({})
      expect(host.live.has(first.sessionId)).toBe(false)
      expect(host.live.has(childLocalId)).toBe(false)
      expect(host.live.has(second.sessionId)).toBe(true)
      expect(host.persisted.get(first.sessionId)?.closed).toBe(true)
      expect(host.persisted.get(childLocalId)?.closed).toBe(true)
      const diskAfterFirst = readFileSync(registryPath, 'utf8')
      const persisted = JSON.parse(diskAfterFirst) as { version: number; sessions: Record<string, { parentLocalId?: string }> }
      expect(Object.keys(persisted.sessions)).toEqual([second.sessionId])
      expect(Object.values(persisted.sessions).every(row => row.parentLocalId === undefined)).toBe(true)

      // And re-emitting the same deletion is an idempotent no-op
      host.dispatch('workspace/session-deleted', { sessionIds: [first.sessionId] })
      expect(readFileSync(registryPath, 'utf8')).toBe(diskAfterFirst)
    } finally {
      mirror.dispose()
    }
  })

  it('operator sees api-session/removed clean the targeted mirror entry and registry file while leaving other mirrors untouched', async () => {
    // Given two live mirror entries on different aliases
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    manager.setLog('mac', 'remote-1', makeLog({ id: 'remote-1', createdAt: 1, cwd: '/Users/zcl/a', isSeeded: false, delegationDepth: 0 }, []))
    manager.setLog('linux', 'remote-1', makeLog({ id: 'remote-1', createdAt: 1, cwd: '/srv/b', isSeeded: false, delegationDepth: 0 }, []))
    const mirror = makeMirror(manager, host, registryPath)
    try {
      const one = await mirror.openMirror('mac', 'remote-1')
      const two = await mirror.openMirror('linux', 'remote-1')
      expect(one.sessionId).not.toBe(two.sessionId)
      expect(mirror.localIdForRemote('mac', 'remote-1')).toBe(one.sessionId)
      expect(mirror.localIdForRemote('linux', 'remote-1')).toBe(two.sessionId)

      // When one mirror localId receives api-session/removed and an unknown id is emitted
      host.dispatch('api-session/removed', one.sessionId)
      host.dispatch('api-session/removed', 'unknown-local-session')
      host.dispatch('api-session/removed', '')

      // Then only the targeted localId mapping is removed on disk and in memory
      expect(mirror.localIdForRemote('mac', 'remote-1')).toBeUndefined()
      expect(mirror.localIdForRemote('linux', 'remote-1')).toBe(two.sessionId)
      expect(host.live.has(one.sessionId)).toBe(false)
      expect(host.live.has(two.sessionId)).toBe(true)
      const persisted = JSON.parse(readFileSync(registryPath, 'utf8')) as { sessions: Record<string, { localId: string; alias: string; remoteId: string }> }
      expect(Object.keys(persisted.sessions)).toEqual([two.sessionId])
      expect(persisted.sessions[two.sessionId]).toMatchObject({ localId: two.sessionId, alias: 'linux', remoteId: 'remote-1' })

      // And a fresh mirror instance over the same registry file loads only surviving records
      mirror.dispose()
      const reloaded = makeMirror(manager, host, registryPath)
      try {
        expect(reloaded.sessionIds()).toEqual([two.sessionId])
        expect(reloaded.localIdForRemote('mac', 'remote-1')).toBeUndefined()
      } finally {
        reloaded.dispose()
      }
    } finally {
      mirror.dispose()
    }
  })

  it('operator ordinary release, session-stop, and mirror dispose never wipe mirror registry entries', async () => {
    // Given a live mirror entry with persisted registry state
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    seedTwoParentsWithChildren(manager)
    const mirror = makeMirror(manager, host, registryPath)
    const opened = await mirror.openMirror('mac', 'parent-b')
    const diskBefore = readFileSync(registryPath, 'utf8')

    // When ordinary release / session-stop lifecycle signals fire for that localId
    host.dispatch('session/disposed', host.live.get(opened.sessionId))
    host.dispatch('workspace/session-stop', { sessionIds: [opened.sessionId] })

    // Then the mirror registry and its file remain intact
    expect(mirror.sessionIds()).toContain(opened.sessionId)
    expect(mirror.localIdForRemote('mac', 'parent-b')).toBe(opened.sessionId)
    expect(readFileSync(registryPath, 'utf8')).toBe(diskBefore)

    // When the mirror itself is disposed (detaching live sessions) and late events arrive
    mirror.dispose()
    host.dispatch('workspace/session-deleted', { sessionIds: [opened.sessionId] })
    host.dispatch('api-session/removed', opened.sessionId)

    // Then subscriptions were removed on dispose and persisted registry was not wiped
    expect(host.handlerCount('workspace/session-deleted')).toBe(0)
    expect(host.handlerCount('api-session/removed')).toBe(0)
    expect(host.live.has(opened.sessionId)).toBe(false)
    expect(readFileSync(registryPath, 'utf8')).toBe(diskBefore)
  })

  it('operator reopening a deleted mirror from the remote host recreates clean local mappings', async () => {
    // Given a mirrored parent that was removed via host deletion
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    seedTwoParentsWithChildren(manager)
    const mirror = makeMirror(manager, host, registryPath)
    try {
      const first = await mirror.openMirror('mac', 'parent-a')
      const childFirst = mirror.localIdForRemote('mac', 'child-a')!
      host.dispatch('workspace/session-deleted', { sessionIds: [first.sessionId] })
      expect(mirror.localIdForRemote('mac', 'parent-a')).toBeUndefined()

      // When the remote session is opened again later
      const reopened = await mirror.openMirror('mac', 'parent-a')
      const childReopened = mirror.localIdForRemote('mac', 'child-a')!

      // Then registry and local catalog point at the recreated live local sessions again
      expect(reopened.sessionId).toBe(first.sessionId)
      expect(childReopened).toBe(childFirst)
      expect(host.live.has(reopened.sessionId)).toBe(true)
      expect(host.live.has(childReopened)).toBe(true)
      expect(mirror.parentMap()[childReopened]).toBe(reopened.sessionId)
      const catalogData = host.live.get(reopened.sessionId)!.log
        .filter(event => event.type === 'subagent/catalog')
        .map(event => (event.data as { childId: string }).childId)
      expect(catalogData).toEqual([childReopened, 'ext-a'])
    } finally {
      mirror.dispose()
    }
  })

  it('operator gets subagent/catalog childId rewritten to the pre-mirrored local id before session.append for seed and incremental batches', async () => {
    // Given a remote parent with local and external children and another child arriving incrementally
    const manager = new FakeManager()
    const host = new FakeHost()
    const registryPath = join(tempDir(), 'mirrors.json')
    seedTwoParentsWithChildren(manager)
    manager.setLog('mac', 'child-later', makeLog({ id: 'child-later', createdAt: 9, cwd: '/Users/zcl/app', parentSession: 'parent-a', isSeeded: false, origin: 'subagent', delegationDepth: 1 }, []))
    const appendedInputs: Array<unknown> = []
    const originalPrepare = host.sessions.prepare
    host.sessions.prepare = (data, options) => {
      const session = originalPrepare(data, options)
      const originalAppend = session.append.bind(session)
      session.append = ((...args: unknown[]) => {
        appendedInputs.push(...(Array.isArray(args[0]) ? args[0] : [args]))
        return (originalAppend as (...inner: unknown[]) => unknown)(...args)
      }) as typeof session.append
      return session
    }
    const mirror = makeMirror(manager, host, registryPath)
    try {
      // When opening the parent and later syncing a new catalog event
      const opened = await mirror.openMirror('mac', 'parent-a')
      const childLocalId = mirror.localIdForRemote('mac', 'child-a')!
      manager.logs.get('mac\0parent-a')!.events.push(
        rawEvent('subagent/catalog', 2, { version: 3, childId: 'child-later', childCreatedAt: 9, mode: 'continuable', label: 'late', name: 'late' }),
      )
      manager.bump('mac', 'parent-a')
      await mirror.syncNow()
      const laterLocalId = mirror.localIdForRemote('mac', 'child-later')!

      // Then local log catalog childIds are local mirror ids while external and remote source logs keep their ids
      const localLog = host.live.get(opened.sessionId)!.log
      const localCatalog = localLog.filter(event => event.type === 'subagent/catalog').map(event => event.data)
      expect(localCatalog).toEqual([
        expect.objectContaining({ childId: childLocalId, mode: 'continuable' }),
        expect.objectContaining({ childId: 'ext-a', mode: 'external' }),
        expect.objectContaining({ childId: laterLocalId, mode: 'continuable' }),
      ])
      expect(laterLocalId).toMatch(/^child-later-[0-9a-f]{8}$/)
      expect(appendedInputs.filter(input => Array.isArray(input) && input[0] === 'subagent/catalog').map(input => (input as unknown[])[1]))
        .toEqual(localCatalog)
      const remoteCatalog = manager.logs.get('mac\0parent-a')!.events
        .filter(event => event.type === 'subagent/catalog')
        .map(event => (event.data as { childId: string }).childId)
      expect(remoteCatalog).toEqual(['child-a', 'ext-a', 'child-later'])
    } finally {
      mirror.dispose()
    }
  })
})
