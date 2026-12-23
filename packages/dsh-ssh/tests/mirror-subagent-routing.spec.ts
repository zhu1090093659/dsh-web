import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RemoteSessionMirror } from '../src/remote-projects/mirror.ts'
import { RemoteActionError, RemoteProjectsManager } from '../src/remote-projects/manager.ts'
import { makeRemoteProjectsRoutes } from '../src/remote-projects/routes.ts'
import { SSH_API } from '../src/protocol.ts'
import { startHostTurnServer } from '../src/remote-projects/host-turn-server.ts'
import type { HostTurnResponse } from '../src/remote-projects/host-turn-protocol.ts'

const tempDirs: string[] = []
const closers: Array<() => void> = []

afterEach(() => {
  for (const close of closers.splice(0).reverse()) close()
  for (const dir of tempDirs.splice(0).reverse()) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

interface RawEvent {
  type: string
  seq: number
  time: number
  data: unknown
  surfaceOp?: unknown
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

function catalogEvent(seq: number, childId: string, label: string, mode: string = 'continuable'): RawEvent {
  return rawEvent('subagent/catalog', seq, { version: 3, childId, childCreatedAt: 1_700_000_000_000, mode, label })
}

class FakeManager {
  logs = new Map<string, RawLog>()
  selectModelCalls: Array<Record<string, unknown>> = []
  failSelectModel?: string

  setLog(alias: string, sessionId: string, header: Record<string, unknown>, events: RawEvent[]): void {
    this.logs.set(`${alias}\0${sessionId}`, { header: { type: 'session', version: 4, ...header }, events: events.slice(), fileVersion: 'v1' })
  }

  pushEvent(alias: string, sessionId: string, event: RawEvent): void {
    const log = this.logs.get(`${alias}\0${sessionId}`)
    if (log === undefined) throw new Error('log missing')
    log.events.push(event)
    log.fileVersion = `${log.fileVersion}+${String(event.seq)}`
  }

  beforeReadRaw?: (alias: string, sessionId: string) => Promise<void> | undefined

  async readSessionRawMirror(alias: string, sessionId: string, options: { previousFileVersion?: string; afterSeq?: number } = {}) {
    const gate = this.beforeReadRaw?.(alias, sessionId)
    if (gate !== undefined) await gate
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

  async selectRemoteModel(params: Record<string, unknown>): Promise<void> {
    this.selectModelCalls.push(params)
    if (this.failSelectModel !== undefined) throw new Error(this.failSelectModel)
    const alias = String(params.alias)
    const sessionId = String(params.sessionId)
    const log = this.logs.get(`${alias}\0${sessionId}`)
    if (log !== undefined) {
      const data: Record<string, unknown> = { provider: params.provider, model: params.model }
      if (params.reasoningEffort !== undefined) data.reasoningEffort = params.reasoningEffort
      this.pushEvent(alias, sessionId, rawEvent('model/selection', log.events.length, data))
    }
  }

  async promptRemoteSubagent(): Promise<void> {}
  async interruptRemoteSubagent(): Promise<void> {}
  async cancelRemoteSession(): Promise<void> {}
  cancelTurn(): boolean { return false }
  async runRemoteTurn(): Promise<void> {}
}

class FakeData {
  constructor(public header: Record<string, unknown>, public events: Array<Record<string, unknown>>) {}
  async flush(): Promise<void> {}
  async close(): Promise<void> {}
}

class FakeSession {
  readonly id: string
  readonly header: Record<string, unknown>
  readonly log: Array<Record<string, unknown>>
  constructor(data: FakeData) {
    this.id = String(data.header.id)
    this.header = data.header
    this.log = data.events
  }
  get seq(): number { return this.log.length }
  append(type: unknown, data?: unknown, opts?: unknown): unknown {
    const list: Array<readonly [string, unknown, unknown?]> = Array.isArray(type)
      ? type as Array<readonly [string, unknown, unknown?]>
      : [[String(type), data, opts]]
    const appended: Array<{ seq: number }> = []
    for (const [itemType, itemData, itemOpts] of list) {
      const event: Record<string, unknown> = { type: itemType, seq: this.log.length, time: 1_700_000_100_000 + this.log.length, data: itemData }
      if (itemOpts !== null && typeof itemOpts === 'object') {
        const options = itemOpts as Record<string, unknown>
        if (options.surfaceOp !== undefined) event.surfaceOp = options.surfaceOp
        if (options.sourceEventSeqs !== undefined) event.sourceEventSeqs = options.sourceEventSeqs
      }
      this.log.push(event)
      appended.push({ seq: event.seq as number })
    }
    return Array.isArray(type) ? appended : appended[0]
  }
}

class FakeProjections {
  readonly listeners = new Set<(...args: unknown[]) => void>()
  readonly eventListeners = new Set<(...args: unknown[]) => void>()
  readonly persisted = new Map<string, FakeData>()
  private readonly catalogArrays = new Map<string, Array<Record<string, unknown>>>()

  onChanged(fn: (...args: unknown[]) => void): () => void {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  onEventChanged(fn: (...args: unknown[]) => void): () => void {
    this.eventListeners.add(fn)
    return () => { this.eventListeners.delete(fn) }
  }

  getProjections(subject: { id?: string; header?: Record<string, unknown>; log?: Array<Record<string, unknown>> }): { asOfSeq: number; values: Record<string, unknown> } {
    const id = typeof subject.id === 'string' ? subject.id : String(subject.header?.id)
    const events = subject.log ?? []
    const entries: Array<Record<string, unknown>> = []
    for (const ev of events) {
      if (ev.type !== 'subagent/catalog') continue
      const data = ev.data as Record<string, unknown>
      const row = { id: data.childId, mode: data.mode, label: data.label }
      const index = entries.findIndex(entry => entry.id === data.childId)
      if (index >= 0) { entries[index] = row } else { entries.push(row) }
    }
    const catalog = entries.length === 0 ? (this.catalogArrays.get(id) ?? []) : entries
    this.catalogArrays.set(id, catalog)
    return { asOfSeq: events.length - 1, values: { subagentCatalog: catalog } }
  }

  emitCatalog(session: unknown, catalog: Array<Record<string, unknown>>, seq: number): void {
    const changes = [{ key: 'subagentCatalog', val: catalog }]
    for (const fn of this.eventListeners) fn(session, changes, seq)
    for (const fn of this.listeners) fn(session, 'subagentCatalog', catalog, seq)
  }
}

class FakeHost {
  readonly persisted: Map<string, FakeData>
  readonly live = new Map<string, FakeSession>()
  readonly createCalls: string[] = []
  readonly enterCalls: string[] = []
  readonly projections = new FakeProjections()
  constructor(persisted?: Map<string, FakeData>) {
    this.persisted = persisted ?? new Map<string, FakeData>()
  }
  readonly sessionData = {
    create: async (header: Record<string, unknown>, options: { seed?: readonly unknown[] } = {}): Promise<FakeData> => {
      this.createCalls.push(String(header.id))
      const data = new FakeData({ ...header }, [...(options.seed ?? [])] as Array<Record<string, unknown>>)
      this.persisted.set(String(header.id), data)
      this.projections.persisted.set(String(header.id), data)
      return data
    },
    open: async (id: string): Promise<FakeData> => {
      const data = this.persisted.get(id)
      if (data === undefined) throw new Error('not found')
      return data
    },
  }
  readonly sessions = {
    prepare: (data: FakeData, options: { mode: 'create' | 'restore' }): FakeSession => {
      if (options.mode === 'restore' && data.events.at(-1)?.type !== 'session/end-seed') {
        data.events.push({ type: 'session/end-seed', seq: data.events.length, time: 1_700_000_200_000, data: {} })
      }
      return new FakeSession(data)
    },
    enter: (session: FakeSession): (() => void) => {
      this.enterCalls.push(session.id)
      this.live.set(session.id, session)
      return () => { if (this.live.get(session.id) === session) this.live.delete(session.id) }
    },
    announce: (): void => {},
  }
  ctx = {
    get: (name: string): unknown => {
      if (name === 'sessionData') return this.sessionData
      if (name === 'sessions') return this.sessions
      if (name === 'sessionProjections') return this.projections
      return undefined
    },
    logger: { warn: (): void => {} },
  }
}

function makeMirror(manager: FakeManager, host: FakeHost, registryPath: string): RemoteSessionMirror {
  return new RemoteSessionMirror({
    manager: manager as unknown as RemoteProjectsManager,
    ctx: host.ctx,
    pollMs: 0,
    registryPath,
  })
}

function seedParentAndChild(manager: FakeManager): void {
  manager.setLog('mac', 'p-remote', { id: 'p-remote', cwd: '/Users/zcl/app', delegationDepth: 0 }, [
    rawEvent('user/message', 0, { role: 'user', content: [{ type: 'text', text: 'setup baseline' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
    catalogEvent(1, 'c-remote', 'Backup audit of historical bugs'),
    catalogEvent(2, 'c-ext', 'External run', 'external'),
  ])
  manager.setLog('mac', 'c-remote', { id: 'c-remote', cwd: '/Users/zcl/app', origin: 'subagent', parentSession: 'p-remote', delegationDepth: 1, agentPreset: 'liangshen' }, [
    rawEvent('subagent/descriptor', 0, { mode: 'continuable', label: 'Backup audit of historical bugs' }),
    rawEvent('model/selection', 1, { provider: 'magpie', model: 'ollama-cloud/deepseek-v4.1-flash:1214', reasoningEffort: 'max' }),
    rawEvent('user/message', 2, { role: 'user', content: [{ type: 'text', text: 'audit repo' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
  ])
  manager.setLog('mac', 'c-ext', { id: 'c-ext', cwd: '/Users/zcl/app', origin: 'subagent', parentSession: 'p-remote', delegationDepth: 1 }, [])
}

describe('remote mirror subagent catalog and parent address resolution', () => {
  it('operator mirroring a parent maps subagentCatalog ids to live local child ids across baseline and listener feeds', async () => {
    // Given a remote parent with a child catalog whose local mirror id differs from remoteId
    const manager = new FakeManager()
    const host = new FakeHost()
    seedParentAndChild(manager)
    const preBaselineCalls: Array<unknown> = []
    const preEventCalls: Array<unknown> = []
    host.projections.onChanged((_session, key, value) => { preBaselineCalls.push([key, value]) })
    host.projections.onEventChanged((_session, changes) => { preEventCalls.push(changes) })
    const registryPath = join(makeTempDir('dsh-mirror-sub-'), 'mirrors.json')
    const mirror = makeMirror(manager, host, registryPath)
    closers.push(() => { mirror.dispose() })

    // When the operator opens the remote parent
    const opened = await mirror.openMirror('mac', 'p-remote')
    const childLocalId = mirror.localIdForRemote('mac', 'c-remote') as string
    const parentSession = host.live.get(opened.sessionId) as FakeSession
    const childSession = host.live.get(childLocalId) as FakeSession

    // Then the child is mirrored live before catalog publication, its header names the local parent id, and projections carry local ids
    expect(childLocalId).not.toBe('c-remote')
    expect(childSession.header.id).toBe(childLocalId)
    expect(childSession.header.parentSession).toBe(opened.sessionId)
    expect(childSession.header.origin).toBe('subagent')
    expect(childSession.log.some(event => event.type === 'model/selection')).toBe(true)
    const snapshot = host.projections.getProjections(parentSession)
    expect(snapshot.values.subagentCatalog).toEqual([
      { id: childLocalId, mode: 'continuable', label: 'Backup audit of historical bugs' },
      { id: 'c-ext', mode: 'external', label: 'External run' },
    ])
    expect(mirror.parentMap()[childLocalId]).toBe(opened.sessionId)
    expect(mirror.modeMap()[childLocalId]).toBe('continuable')
    expect(mirror.localIdForRemote('mac', 'c-ext')).toBe(undefined)
    const childTargets = mirror.targets().filter(row => row.localId === childLocalId)
    expect(childTargets).toEqual([{ localId: childLocalId, alias: 'mac', remoteId: 'c-remote' }])

    // When projection change feeds publish a raw remote-id catalog after an incremental append
    const postBaselineCalls: Array<unknown> = []
    const postEventCalls: Array<unknown> = []
    host.projections.onChanged((_session, key, value) => { postBaselineCalls.push([key, value]) })
    host.projections.onEventChanged((_session, changes) => { postEventCalls.push(changes) })
    const rawCatalog = [{ id: 'c-remote', mode: 'continuable', label: 'Backup audit of historical bugs' }]
    host.projections.emitCatalog(parentSession, rawCatalog, 3)

    // Then both listeners registered before and after mirror installation receive mapped local ids
    expect(preBaselineCalls.at(-1)).toEqual(['subagentCatalog', [{ id: childLocalId, mode: 'continuable', label: 'Backup audit of historical bugs' }]])
    expect(postBaselineCalls.at(-1)).toEqual(['subagentCatalog', [{ id: childLocalId, mode: 'continuable', label: 'Backup audit of historical bugs' }]])
    expect(preEventCalls.at(-1)).toEqual([{ key: 'subagentCatalog', val: [{ id: childLocalId, mode: 'continuable', label: 'Backup audit of historical bugs' }] }])
    expect(postEventCalls.at(-1)).toEqual([{ key: 'subagentCatalog', val: [{ id: childLocalId, mode: 'continuable', label: 'Backup audit of historical bugs' }] }])
  })

  it('operator opening a child directly resolves its local parent mirror so header.parentSession matches', async () => {
    // Given a remote child session with origin subagent and a remote parentSession id
    const manager = new FakeManager()
    const host = new FakeHost()
    seedParentAndChild(manager)
    const registryPath = join(makeTempDir('dsh-mirror-child-'), 'mirrors.json')
    const mirror = makeMirror(manager, host, registryPath)
    closers.push(() => { mirror.dispose() })

    // When the operator opens the child directly without opening the parent first
    const opened = await mirror.openMirror('mac', 'c-remote')
    const parentLocalId = mirror.localIdForRemote('mac', 'p-remote') as string
    const childSession = host.live.get(opened.sessionId) as FakeSession
    const parentSession = host.live.get(parentLocalId) as FakeSession

    // Then the parent is mirrored too, child header points at parent local id, and parent catalog maps child local id
    expect(parentLocalId).not.toBe('')
    expect(childSession.header.parentSession).toBe(parentLocalId)
    expect(childSession.header.id).toBe(opened.sessionId)
    expect(mirror.parentMap()[opened.sessionId]).toBe(parentLocalId)
    expect(host.projections.getProjections(parentSession).values.subagentCatalog).toEqual([
      { id: opened.sessionId, mode: 'continuable', label: 'Backup audit of historical bugs' },
      { id: 'c-ext', mode: 'external', label: 'External run' },
    ])
  })

  it('operator disposing the mirror restores sessionProjections and leaks neither pre-existing nor new listeners', async () => {
    // Given listeners subscribed before mirror creation and their official-style disposers
    const manager = new FakeManager()
    const host = new FakeHost()
    seedParentAndChild(manager)
    const originalGetProjections = host.projections.getProjections
    const originalEventSet = host.projections.eventListeners
    const originalKeySet = host.projections.listeners
    const earlyCalls: Array<unknown> = []
    const lateCalls: Array<unknown> = []
    const keyCalls: Array<unknown> = []
    const listenerB = (...args: unknown[]): void => { void args }
    const disposeEarly = host.projections.onEventChanged((_session, changes) => { earlyCalls.push(changes) })
    const disposeEarlyKey = host.projections.onChanged((_session, key, value) => { keyCalls.push([key, value]) })
    host.projections.onChanged(listenerB as (...args: unknown[]) => void)
    const registryPath = join(makeTempDir('dsh-mirror-disp-'), 'mirrors.json')
    const mirror = makeMirror(manager, host, registryPath)
    await mirror.openMirror('mac', 'p-remote')
    const parentSession = host.live.get(mirror.localIdForRemote('mac', 'p-remote') as string) as FakeSession

    // When an early listener is disposed through its pre-mirror disposer and a late listener is subscribed then disposed
    disposeEarly()
    host.projections.emitCatalog(parentSession, [{ id: 'c-remote', mode: 'continuable', label: 'L' }], 2)
    const disposeLate = host.projections.onEventChanged((_session, changes) => { lateCalls.push(changes) })
    host.projections.emitCatalog(parentSession, [{ id: 'c-remote', mode: 'continuable', label: 'L' }], 3)
    disposeLate()
    host.projections.emitCatalog(parentSession, [{ id: 'c-remote', mode: 'continuable', label: 'L' }], 4)

    // Then the early event listener stopped at disposeEarly and the late event listener received only the middle emission
    const eventEntries = lateCalls.filter(entry => Array.isArray(entry))
    expect(earlyCalls).toEqual([])
    expect(eventEntries).toEqual([[{ key: 'subagentCatalog', val: [{ id: childIdOf(mirror, 'c-remote'), mode: 'continuable', label: 'L' }] }]])

    // And when the pre-mirror key listener is disposed via its original disposer
    disposeEarlyKey()
    const keyCallsBefore = keyCalls.length
    host.projections.emitCatalog(parentSession, [{ id: 'c-remote', mode: 'continuable', label: 'K' }], 5)

    // Then no further key notifications reach the disposed key listener
    expect(keyCalls.length).toBe(keyCallsBefore)

    // When the mirror itself is disposed
    mirror.dispose()

    // Then sessionProjections methods and Set fields are restored to exact originals and listener B stays subscribed once by reference
    expect(host.projections.getProjections).toBe(originalGetProjections)
    expect(host.projections.eventListeners).toBe(originalEventSet)
    expect(host.projections.listeners).toBe(originalKeySet)
    expect([...originalEventSet]).toEqual([])
    expect([...originalKeySet]).toEqual([listenerB])
    host.projections.onChanged((_s, _k, v) => { void v })
    expect(originalKeySet.size).toBe(2)
    void lateCalls
  })

  it('operator opening a parent maps subagentCatalog ids in synchronous append delta frames received by pre-registered listeners', async () => {
    // Given a host session store whose append synchronously publishes subagentCatalog deltas to boot-time listeners
    const manager = new FakeManager()
    const host = new FakeHost()
    seedParentAndChild(manager)
    const originalPrepare = host.sessions.prepare
    host.sessions.prepare = (data: FakeData, options: { mode: 'create' | 'restore' }): FakeSession => {
      const session = originalPrepare(data, options)
      const originalAppend = session.append.bind(session)
      session.append = (type: unknown, itemData?: unknown, opts?: unknown): unknown => {
        const result = originalAppend(type, itemData, opts)
        const tuples: Array<readonly [string, unknown]> = Array.isArray(type)
          ? type as Array<readonly [string, unknown]>
          : [[String(type), itemData]]
        for (const [t, d] of tuples) {
          if (t !== 'subagent/catalog' || d === null || typeof d !== 'object') continue
          const rawCatalog: Array<Record<string, unknown>> = []
          for (const ev of session.log) {
            if (ev.type !== 'subagent/catalog') continue
            const data = ev.data as Record<string, unknown>
            rawCatalog.push({ id: data.childId, mode: data.mode, label: data.label })
          }
          host.projections.emitCatalog(session, rawCatalog, session.seq - 1)
        }
        return result
      }
      return session
    }
    const observedIds: string[][] = []
    host.projections.onEventChanged((_session, changes) => {
      for (const change of changes as Array<{ key?: string; val?: Array<{ id: string }> }>) {
        if (change && change.key === 'subagentCatalog' && Array.isArray(change.val)) {
          observedIds.push(change.val.map(item => item.id))
        }
      }
    })
    const mirror = makeMirror(manager, host, join(makeTempDir('dsh-mirror-delta-'), 'mirrors.json'))
    closers.push(() => { mirror.dispose() })

    // When the operator opens the parent mirror for the first time
    await mirror.openMirror('mac', 'p-remote')
    const childLocalId = mirror.localIdForRemote('mac', 'c-remote') as string
    const childBatches = observedIds.filter(ids => ids.includes('c-remote') || ids.includes(childLocalId))

    // Then pre-registered listeners receive only local child ids, never the remote child id
    expect(childLocalId).not.toBe('c-remote')
    expect(childBatches.length).toBeGreaterThan(0)
    expect(childBatches.map(ids => ids[0])).toEqual(childBatches.map(() => childLocalId))
  })

  it('operator mirroring non-mirror sessions leaves their projection catalogs untouched', async () => {
    // Given a mirror of a remote session and a local non-mirror session id in projections
    const manager = new FakeManager()
    const host = new FakeHost()
    seedParentAndChild(manager)
    const mirror = makeMirror(manager, host, join(makeTempDir('dsh-mirror-passthru-'), 'mirrors.json'))
    closers.push(() => { mirror.dispose() })
    await mirror.openMirror('mac', 'p-remote')

    // When a non-mirror session requests projections through sessionProjections
    const localSession = new FakeSession(new FakeData({ id: 'local-plain', cwd: '/home/zcl' }, [{ ...catalogEvent(0, 'remote-looking-child', 'L') }]))
    const snapshot = host.projections.getProjections(localSession)

    // Then its catalog keeps the original child id without mirror remapping
    expect(snapshot.values.subagentCatalog).toEqual([{ id: 'remote-looking-child', mode: 'continuable', label: 'L' }])
  })
})

function childIdOf(mirror: RemoteSessionMirror, remoteId: string): string {
  return mirror.localIdForRemote('mac', remoteId) as string
}

describe('remote mirror model selection routing', () => {
  it('operator changing a mirrored subagent model sends remote childId over selectRemoteModel and syncs model/selection', async () => {
    // Given an open mirrored subagent session
    const manager = new FakeManager()
    const host = new FakeHost()
    seedParentAndChild(manager)
    const mirror = makeMirror(manager, host, join(makeTempDir('dsh-mirror-model-'), 'mirrors.json'))
    closers.push(() => { mirror.dispose() })
    await mirror.openMirror('mac', 'p-remote')
    const childLocalId = mirror.localIdForRemote('mac', 'c-remote') as string

    // When the operator selects a new model for the mirror child
    const result = await mirror.selectModelMirror(childLocalId, { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })
    const childSession = host.live.get(childLocalId) as FakeSession
    const modelEvents = childSession.log.filter(event => event.type === 'model/selection').map(event => event.data)

    // Then the remote child id was targeted on the remote host and the local mirror log received the new selection
    expect(result).toEqual({ selected: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' } })
    expect(manager.selectModelCalls).toEqual([{
      alias: 'mac',
      sessionId: 'c-remote',
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
      subagent: true,
    }])
    expect(modelEvents.at(-1)).toEqual({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })
  })

  it('operator changing a mirrored root model passes subagent false and propagates remote selection failures', async () => {
    // Given an open mirrored parent session
    const manager = new FakeManager()
    const host = new FakeHost()
    seedParentAndChild(manager)
    const mirror = makeMirror(manager, host, join(makeTempDir('dsh-mirror-rootmodel-'), 'mirrors.json'))
    closers.push(() => { mirror.dispose() })
    const opened = await mirror.openMirror('mac', 'p-remote')

    // When the operator selects a model for the root mirror and when remote selection fails
    const ok = await mirror.selectModelMirror(opened.sessionId, { provider: 'magpie', model: 'model-a' })
    manager.failSelectModel = 'remote model rejected'
    const failure = await mirror.selectModelMirror(opened.sessionId, { provider: 'magpie', model: 'bad' }).then(() => 'resolved', (error: unknown) => String((error as Error).message))

    // Then root selection sends subagent false and failures reject cleanly
    expect(ok).toEqual({ selected: { provider: 'magpie', model: 'model-a' } })
    expect(manager.selectModelCalls[0]).toMatchObject({ alias: 'mac', sessionId: 'p-remote', subagent: false, model: 'model-a' })
    expect(failure).toBe('remote model rejected')
  })

  it.runIf(process.platform !== 'win32')('operator running selectRemoteModel over the host-turn unix socket invokes remote session and subagent controllers', async () => {
    // Given a real unix socket host-turn server with fake remote sessionController and subagents
    const socketPath = join(makeTempDir('dsh-select-model-sock-'), 'dsh-ssh-host-turn.sock')
    const sessionCalls: Array<Record<string, unknown>> = []
    const subagentCalls: Array<Record<string, unknown>> = []
    const controller = {
      selectModel: async (request: Record<string, unknown>) => {
        if (request.model === 'missing-model') {
          const error = new Error('model is unavailable on remote') as Error & { code?: string }
          error.code = 'session/model-unavailable'
          throw error
        }
        sessionCalls.push(request)
        return { selected: request }
      },
    }
    const subagents = {
      selectModelByUser: async (request: Record<string, unknown>) => {
        subagentCalls.push(request)
        return { selected: request }
      },
    }
    const server = startHostTurnServer({ get: (name: string) => (name === 'sessionController' ? controller : name === 'subagents' ? subagents : undefined) }, { socketPath })
    if (server === undefined) throw new Error('server unavailable')
    closers.push(() => { server.close() })
    await server.ready

    // When requests arrive for a root session, a subagent, and an invalid model
    const rootResp = await socketRequest(socketPath, { op: 'select-model', sessionId: 's-root', provider: 'p1', model: 'm1', reasoningEffort: 'max' })
    const childResp = await socketRequest(socketPath, { op: 'select-model', sessionId: 'c-sub', provider: 'p2', model: 'm2', subagent: true })
    const badResp = await socketRequest(socketPath, { op: 'select-model', sessionId: 's-root', provider: 'p1', model: 'missing-model' })

    // Then each kind dispatches to its matching remote controller and business errors carry their code
    expect(rootResp).toEqual([{ type: 'selected-model' }])
    expect(sessionCalls).toEqual([{ sessionId: 's-root', provider: 'p1', model: 'm1', reasoningEffort: 'max' }])
    expect(childResp).toEqual([{ type: 'selected-model' }])
    expect(subagentCalls).toEqual([{ childSessionId: 'c-sub', provider: 'p2', model: 'm2' }])
    expect(badResp).toEqual([{ type: 'error', error: 'model is unavailable on remote', code: 'session/model-unavailable' }])
  })

  it('operator mapping host-turn responses in selectRemoteModel surfaces unsupported bridge and remote error codes', async () => {
    // Given a manager instance with scripted hostTurnResponses results
    const sent: Array<Record<string, unknown>> = []
    let scripted: Array<Record<string, unknown>> = [{ type: 'selected-model' }]
    const fake = {
      hostTurnResponses: async (_alias: string, request: Record<string, unknown>) => {
        sent.push(request)
        return scripted
      },
    }
    const run = (params: Record<string, unknown>): Promise<void> => RemoteProjectsManager.prototype.selectRemoteModel.call(fake as never, params as never)

    // When selectRemoteModel succeeds, sees unknown operation, sees remote error, and sees no acknowledgement
    await run({ alias: 'mac', sessionId: 'c1', provider: 'p', model: 'm', subagent: true })
    scripted = [{ type: 'error', error: 'unknown operation' }]
    const unsupported = await run({ alias: 'mac', sessionId: 's1', provider: 'p', model: 'm' }).then((): RemoteActionError => new RemoteActionError('resolved'), (error: unknown) => error as RemoteActionError)
    scripted = [{ type: 'error', error: 'bad model', code: 'subagent/model-unavailable' }]
    const remoteError = await run({ alias: 'mac', sessionId: 'c1', provider: 'p', model: 'm', subagent: true }).then((): RemoteActionError => new RemoteActionError('resolved'), (error: unknown) => error as RemoteActionError)
    scripted = []
    const empty = await run({ alias: 'mac', sessionId: 's1', provider: 'p', model: 'm' }).then(() => 'ok', (error: unknown) => (error as Error).message)

    // Then request wire shape and error codes/messages match each response kind
    expect(sent[0]).toEqual({ op: 'select-model', sessionId: 'c1', provider: 'p', model: 'm', subagent: true })
    expect(unsupported.code).toBe('ssh/host-turn-model-unsupported')
    expect(remoteError.code).toBe('subagent/model-unavailable')
    expect(remoteError.message).toBe('bad model')
    expect(empty).toBe('remote model selection returned no acknowledgement')
  })
})

function socketRequest(socketPath: string, payload: unknown): Promise<HostTurnResponse[]> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(socketPath)
    let buffer = ''
    const out: HostTurnResponse[] = []
    conn.setEncoding('utf8')
    conn.on('connect', () => { conn.write(JSON.stringify(payload) + '\n') })
    conn.on('data', (chunk: string) => {
      buffer += chunk
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line !== '') out.push(JSON.parse(line) as HostTurnResponse)
        nl = buffer.indexOf('\n')
      }
    })
    conn.on('end', () => { resolve(out) })
    conn.on('close', () => { resolve(out) })
    conn.on('error', reject)
  })
}

describe('remote mirror review regression coverage', () => {
  it('operator with sessionProjections mounting after mirror construction gets hooks via ctx.inject and restores them on HMR and dispose', async () => {
    // Given a Cordis-like ctx.inject that defers callback until sessionProjections becomes available
    const manager = new FakeManager()
    const host = new FakeHost()
    seedParentAndChild(manager)
    const originalGetProjections = host.projections.getProjections
    let projectionsAvailable = false
    let capturedCallback: ((inner: { get?(name: string): unknown }) => (() => void) | void) | undefined
    let forkDisposed = false
    const fakeInject = (_deps: readonly string[], callback: (inner: { get?(name: string): unknown }) => (() => void) | void) => {
      capturedCallback = callback
      return { dispose: () => { forkDisposed = true } }
    }
    const mirrorCtx = {
      get: (name: string): unknown => {
        if (name === 'sessionData') return host.sessionData
        if (name === 'sessions') return host.sessions
        if (name === 'sessionProjections' && projectionsAvailable) return host.projections
        return undefined
      },
      inject: fakeInject,
      logger: { warn: (): void => {} },
    }
    const registryPath = join(makeTempDir('dsh-mirror-inject-'), 'mirrors.json')
    const mirror = new RemoteSessionMirror({
      manager: manager as unknown as RemoteProjectsManager,
      ctx: mirrorCtx,
      pollMs: 0,
      registryPath,
    })
    closers.push(() => { mirror.dispose() })

    // Then hooks are not installed yet while the service is absent
    expect(host.projections.getProjections).toBe(originalGetProjections)
    expect(typeof capturedCallback).toBe('function')

    // When sessionProjections becomes available and Cordis activates the injected callback
    projectionsAvailable = true
    const inner = { get: (name: string) => (name === 'sessionProjections' ? host.projections : undefined) }
    const restoreCallback = capturedCallback!(inner)

    // Then getProjections is wrapped and catalog ids map to local mirror ids after open
    expect(host.projections.getProjections).not.toBe(originalGetProjections)
    const opened = await mirror.openMirror('mac', 'p-remote')
    const childLocalId = mirror.localIdForRemote('mac', 'c-remote') as string
    expect(childLocalId).not.toBe('c-remote')
    expect(opened.sessionId).not.toBe('')

    // When the injected callback cleanup runs (simulating service HMR teardown) and re-runs on re-provide
    restoreCallback?.()
    expect(host.projections.getProjections).toBe(originalGetProjections)
    const restoreAgain = capturedCallback!(inner)
    expect(host.projections.getProjections).not.toBe(originalGetProjections)

    // And when mirror.dispose() runs it disposes the fork handle and restores original getProjections
    mirror.dispose()
    expect(forkDisposed).toBe(true)
    expect(host.projections.getProjections).toBe(originalGetProjections)
    restoreAgain?.()
    expect(host.projections.getProjections).toBe(originalGetProjections)
  })

  it('operator on a minimal ctx without inject installs hooks lazily on openMirror once sessionProjections appears', async () => {
    // Given a minimal ctx without inject where sessionProjections is absent at mirror construction
    const manager = new FakeManager()
    const host = new FakeHost()
    seedParentAndChild(manager)
    let projectionsReady = false
    const minimalCtx = {
      get: (name: string): unknown => {
        if (name === 'sessionData') return host.sessionData
        if (name === 'sessions') return host.sessions
        if (name === 'sessionProjections' && projectionsReady) return host.projections
        return undefined
      },
      logger: { warn: (): void => {} },
    }
    const originalGetProjections = host.projections.getProjections
    const mirror = makeMirror(manager, { ctx: minimalCtx } as unknown as FakeHost, join(makeTempDir('dsh-mirror-lazy-'), 'mirrors.json'))
    closers.push(() => { mirror.dispose() })
    expect(host.projections.getProjections).toBe(originalGetProjections)

    // When sessionProjections appears and openMirror runs its lazy ensure before appending events
    projectionsReady = true
    const opened = await mirror.openMirror('mac', 'p-remote')

    // Then hooks are installed and parent catalog maps to the local child mirror id
    expect(host.projections.getProjections).not.toBe(originalGetProjections)
    const parentSession = host.live.get(opened.sessionId) as FakeSession
    const catalog = host.projections.getProjections(parentSession).values.subagentCatalog as Array<{ id: string }>
    expect(catalog[0]?.id).toBe(mirror.localIdForRemote('mac', 'c-remote'))
  })

  it('operator concurrent mirrorChildren from syncNow and direct openMirror(child) creates and enters one local child session once', async () => {
    // Given an open parent mirror with no children yet and a child log about to arrive in parent catalog
    const manager = new FakeManager()
    const host = new FakeHost()
    manager.setLog('mac', 'p-remote', { id: 'p-remote', cwd: '/Users/zcl/app', delegationDepth: 0 }, [
      rawEvent('user/message', 0, { role: 'user', content: [{ type: 'text', text: 'parent' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
    ])
    manager.setLog('mac', 'c-remote', { id: 'c-remote', cwd: '/Users/zcl/app', origin: 'subagent', parentSession: 'p-remote', delegationDepth: 1 }, [
      rawEvent('subagent/descriptor', 0, { mode: 'continuable', label: 'Child C' })
    ])
    const mirror = makeMirror(manager, host, join(makeTempDir('dsh-mirror-race-'), 'mirrors.json'))
    closers.push(() => { mirror.dispose() })
    const parentOpened = await mirror.openMirror('mac', 'p-remote')
    expect(mirror.localIdForRemote('mac', 'c-remote')).toBe(undefined)

    // And the parent gains a new catalog child whose raw reads block on a shared deferred gate
    manager.pushEvent('mac', 'p-remote', catalogEvent(1, 'c-remote', 'Child C'))
    const childReadReleases: Array<() => void> = []
    manager.beforeReadRaw = (_alias, sessionId) => {
      if (sessionId !== 'c-remote') return undefined
      return new Promise<void>(resolve => { childReadReleases.push(resolve) })
    }
    const syncPromise = mirror.syncNow()
    const openPromise = mirror.openMirror('mac', 'c-remote')
    for (let i = 0; i < 20; i += 1) await Promise.resolve()

    // When both in-flight paths are released to proceed into createEntry concurrently
    for (const release of childReadReleases.splice(0)) release()
    manager.beforeReadRaw = undefined
    await Promise.all([syncPromise, openPromise])
    void parentOpened
    const childLocalId = mirror.localIdForRemote('mac', 'c-remote') as string

    // Then exactly one sessionData.create and one sessions.enter ran for the local child mirror
    expect(host.createCalls.filter(id => id === childLocalId)).toEqual([childLocalId])
    expect(host.enterCalls.filter(id => id === childLocalId)).toEqual([childLocalId])
    expect(childLocalId).not.toBe('c-remote')
    expect(host.live.get(childLocalId)?.header.parentSession).toBe(mirror.localIdForRemote('mac', 'p-remote'))
  })

  it('operator opening a child whose parentSession graph contains a cycle settles instead of deadlocking', async () => {
    // Given two corrupt subagent logs that name each other as parentSession
    const manager = new FakeManager()
    const host = new FakeHost()
    manager.setLog('mac', 'p-cycle', { id: 'p-cycle', cwd: '/Users/zcl/app', origin: 'subagent', parentSession: 'c-cycle', delegationDepth: 1 }, [])
    manager.setLog('mac', 'c-cycle', { id: 'c-cycle', cwd: '/Users/zcl/app', origin: 'subagent', parentSession: 'p-cycle', delegationDepth: 1 }, [])
    const mirror = makeMirror(manager, host, join(makeTempDir('dsh-mirror-cycle-'), 'mirrors.json'))
    closers.push(() => { mirror.dispose() })

    // When openMirror runs on one node of the cycle
    let settled = false
    const pending = mirror.openMirror('mac', 'c-cycle').then(result => { settled = true; return result })
    for (let i = 0; i < 200; i += 1) await Promise.resolve()
    const result = await pending

    // Then the promise settled deterministically without hanging
    expect(settled).toBe(true)
    expect(typeof result.sessionId).toBe('string')
    expect(result.sessionId.length > 0).toBe(true)
  })

  it('operator after a host restart reads persisted mirror modes and self-heals selectModelMirror for non-live registry entries', async () => {
    // Given a persisted mirror registry from a previous mirror instance and a fresh empty host session store
    const manager = new FakeManager()
    const host1 = new FakeHost()
    seedParentAndChild(manager)
    const registryPath = join(makeTempDir('dsh-mirror-restart-'), 'mirrors.json')
    const mirror1 = makeMirror(manager, host1, registryPath)
    await mirror1.openMirror('mac', 'p-remote')
    const childLocalId = mirror1.localIdForRemote('mac', 'c-remote') as string
    mirror1.dispose()

    const host2 = new FakeHost(host1.persisted)
    const mirror2 = makeMirror(manager, host2, registryPath)
    closers.push(() => { mirror2.dispose() })

    // Then persisted mode is available immediately before any session is re-opened
    expect(mirror2.modeMap()[childLocalId]).toBe('continuable')
    expect(host2.live.size).toBe(0)

    // When selectModelMirror is called directly for that non-live child localId
    const selected = await mirror2.selectModelMirror(childLocalId, { provider: 'magpie', model: 'model-after-restart' })

    // Then it self-heals by opening the mirror entry and sends the selection to the remote child id
    expect(selected).toEqual({ selected: { provider: 'magpie', model: 'model-after-restart' } })
    expect(host2.live.get(childLocalId)).not.toBe(undefined)
    expect(manager.selectModelCalls.at(-1)).toEqual({
      alias: 'mac',
      sessionId: 'c-remote',
      provider: 'magpie',
      model: 'model-after-restart',
      subagent: true,
    })
  })

  it('operator calling the mirror model HTTP route enforces guards and preserves selected result and error codes', async () => {
    // Given a mirror stub with controllable selectModelMirror behavior
    const selectCalls: Array<Record<string, unknown>> = []
    let behavior: 'ok' | 'coded-error' = 'ok'
    const mirrorStub = {
      sessionIds: () => [],
      targets: () => [],
      parentMap: () => ({}),
      modeMap: () => ({}),
      selectModelMirror: async (localSessionId: string, body: Record<string, unknown>) => {
        selectCalls.push({ localSessionId, ...body })
        if (behavior === 'coded-error') {
          const error = new Error('remote DSH host is not running') as Error & { code?: string }
          error.code = 'ssh/host-turn-unavailable'
          throw error
        }
        return { selected: { provider: body.provider, model: body.model, ...(body.reasoningEffort !== undefined ? { reasoningEffort: body.reasoningEffort } : {}) } }
      },
    }
    let allowedFlag = true
    const routes = makeRemoteProjectsRoutes({
      manager: {} as unknown as RemoteProjectsManager,
      allowed: () => allowedFlag,
      mirror: mirrorStub as unknown as never,
    })
    const route = routes.routes.find(r => r.path === SSH_API.projectsMirrorModel)
    if (route === undefined) throw new Error('mirror model route missing')
    const invoke = async (method: string, payload: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
      let status = 0
      let text = ''
      const req = {
        method,
        url: SSH_API.projectsMirrorModel,
        async *[Symbol.asyncIterator]() { if (payload !== undefined) yield Buffer.from(JSON.stringify(payload)) },
      }
      const res = {
        writeHead(code: number) { status = code },
        end(body: string) { text = body },
      }
      await (route.handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res)
      return { status, body: JSON.parse(text) as Record<string, unknown> }
    }

    // When calling with forbidden, wrong method, invalid body, valid payload, and coded failure
    allowedFlag = false
    const forbidden = await invoke('POST', { localSessionId: 'l', provider: 'p', model: 'm' })
    allowedFlag = true
    const wrongMethod = await invoke('GET', { localSessionId: 'l', provider: 'p', model: 'm' })
    const badBody = await invoke('POST', { localSessionId: 'l', provider: 'p' })
    const ok = await invoke('POST', { localSessionId: 'l-child', provider: 'p', model: 'm', reasoningEffort: 'max' })
    behavior = 'coded-error'
    const codedErr = await invoke('POST', { localSessionId: 'l-child', provider: 'p', model: 'm2' })

    // Then statuses and error/result codes match each guard and outcome
    expect(forbidden.status).toBe(403)
    expect(wrongMethod.status).toBe(405)
    expect(badBody.status).toBe(400)
    expect(ok.status).toBe(200)
    expect(ok.body).toEqual({ selected: { provider: 'p', model: 'm', reasoningEffort: 'max' } })
    expect(codedErr.status).toBe(400)
    expect(codedErr.body).toEqual({ error: 'remote DSH host is not running', code: 'ssh/host-turn-unavailable' })
    expect(selectCalls).toEqual([
      { localSessionId: 'l-child', provider: 'p', model: 'm', reasoningEffort: 'max' },
      { localSessionId: 'l-child', provider: 'p', model: 'm2' },
    ])
  })
})

