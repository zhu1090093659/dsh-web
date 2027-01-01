import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { SessionDataService, ArraySessionData } from '@deepseek-ai/dsh-session-data'
import type { ReadonlySessionData, SessionData, SessionDataCreateOptions, SessionDataReadOptions, SessionDataWriteOptions } from '@deepseek-ai/dsh-session-data'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { subagentCatalogProjectionDefinition } from '../../../node_modules/@deepseek-ai/dsh-subagent/lib/types/catalog.js'
import { checkSessionLog, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { RemoteSessionMirror } from '../src/remote-projects/mirror.ts'
import type { MirrorContext } from '../src/remote-projects/mirror.ts'
import type { RemoteProjectsManager } from '../src/remote-projects/manager.ts'

interface StoredLog {
  header: SessionHeader
  events: SessionEvent[]
  inheritedEventCount: SessionLogOffset
}

class DurableArrayData extends ArraySessionData {
  private readonly stored: StoredLog

  constructor(log: ReturnType<typeof checkSessionLog>, service: SessionDataService, stored: StoredLog) {
    super(log, service)
    this.stored = stored
  }

  override append(events: readonly SessionEvent[]): void {
    super.append(events)
    for (const event of events) this.stored.events.push(event)
  }
}

class MirrorDataService extends SessionDataService {
  private readonly durable: Map<string, StoredLog>

  constructor(ctx: Context, durable: Map<string, StoredLog>) {
    super(ctx)
    this.durable = durable
  }

  protected override async createData(header: SessionHeader, options: SessionDataCreateOptions): Promise<SessionData> {
    const log = checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot')
    const stored: StoredLog = { header: log.header, events: [...log.events], inheritedEventCount: log.inheritedEventCount }
    this.durable.set(String(header.id), stored)
    return new DurableArrayData(log, this, stored)
  }

  override open(id: SessionId, options: SessionDataWriteOptions): Promise<SessionData>
  override open(id: SessionId, options: SessionDataReadOptions): Promise<ReadonlySessionData>
  override async open(id: SessionId, _options: SessionDataWriteOptions | SessionDataReadOptions): Promise<SessionData> {
    this.assertLive(id)
    const stored = this.durable.get(String(id))
    if (stored === undefined) throw new Error('persisted mirror session not found: ' + String(id))
    const log = checkSessionLog(id, structuredClone(stored.header), stored.events, stored.inheritedEventCount, 'snapshot')
    return new DurableArrayData(log, this, stored)
  }
}

interface RawEvent {
  type: string
  seq: number
  time: number
  data: Record<string, unknown>
}

class StubRemoteManager {
  readonly logs = new Map<string, { header: Record<string, unknown>; events: RawEvent[]; version: number }>()

  setLog(alias: string, sessionId: string, header: Record<string, unknown>, events: RawEvent[]): void {
    this.logs.set(`${alias}\0${sessionId}`, { header: { type: 'session', version: 4, ...header }, events, version: 1 })
  }

  append(alias: string, sessionId: string, data: Record<string, unknown>): void {
    const log = this.logs.get(`${alias}\0${sessionId}`)!
    log.events.push({ type: 'subagent/catalog', seq: log.events.length, time: 1_700_000_000_000 + log.events.length, data })
    log.version += 1
  }

  async readSessionRawMirror(alias: string, sessionId: string, options: { previousFileVersion?: string; afterSeq?: number } = {}) {
    const log = this.logs.get(`${alias}\0${sessionId}`)
    if (log === undefined) throw new Error(`remote session not found: ${sessionId}`)
    const fileVersion = `v${log.version}`
    if (options.previousFileVersion !== undefined && options.previousFileVersion === fileVersion) {
      return { unchanged: true, fileVersion }
    }
    const afterSeq = options.afterSeq ?? -1
    return {
      unchanged: false,
      fileVersion,
      headerLine: JSON.stringify(log.header),
      eventLines: log.events.filter(event => event.seq > afterSeq).map(event => JSON.stringify(event)),
    }
  }
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function bootHost(): Promise<{ ctx: Context; durable: Map<string, StoredLog>; tempDir: string }> {
  const durable = new Map<string, StoredLog>()
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-ssh-native-proj-'))
  const ctx = new Context()
  await ctx.plugin(class extends MirrorDataService {
    constructor(inner: Context) { super(inner, durable) }
  })
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SessionStore)
  await new Promise<void>(resolve => { setImmediate(resolve) })
  cleanups.push(async () => {
    await ctx.fiber.dispose()
    rmSync(tempDir, { recursive: true, force: true })
  })
  return { ctx, durable, tempDir }
}

function mirrorContext(ctx: Context): MirrorContext {
  return {
    get: (name: string) => ctx.get(name as never),
    emit: (name: string, ...args: unknown[]) => { (ctx.emit as (...a: unknown[]) => void)(name, ...args) },
    on: ((name: string, listener: (...args: unknown[]) => unknown) => ctx.on(name as never, listener as never)) as MirrorContext['on'],
    logger: { warn: (message: string) => { ctx.logger.warn(message) } },
  }
}

describe('native subagentCatalog projection on mirrored session logs (official alpha.2 drive)', () => {
  it('operator resolves subagentCatalog to local mirror child ids via official projection drive without touching sessionProjections internals', async () => {
    // Given a host with official SessionDataService, SessionProjectionRegistry, subagentCatalog unit, and SessionStore
    const { ctx, durable, tempDir } = await bootHost()
    const projections = ctx.get('sessionProjections') as SessionProjectionRegistry
    const catalogHandle = await projections.register(subagentCatalogProjectionDefinition)
    cleanups.push(() => catalogHandle.dispose())
    const sessions = ctx.get('sessions') as SessionStore

    const privateSets = projections as unknown as { listeners: Set<unknown>; eventListeners: Set<unknown> }
    const protoMethods = ['getProjections', 'onChanged', 'onEventChanged', 'snapshot', 'snapshotData'] as const
    const ownKeysBefore = Reflect.ownKeys(projections)
    const proto = Object.getPrototypeOf(projections) as object
    const protoMethodRefs = new Map(protoMethods.map(method => [method, Reflect.getOwnPropertyDescriptor(proto, method)?.value]))
    const originalListenersSet = privateSets.listeners
    const originalEventListenersSet = privateSets.eventListeners

    const keyEvents: Array<{ key: string; value: unknown }> = []
    const batchEvents: unknown[] = []
    const externalKeyListener = (_session: unknown, key: string, value: unknown): void => { keyEvents.push({ key, value }) }
    const externalEventListener = (...args: unknown[]): void => { batchEvents.push(args[1]) }
    const offKey = projections.onChanged(externalKeyListener as never)
    const offEvent = projections.onEventChanged(externalEventListener as never)
    cleanups.push(offKey, offEvent)

    // And a remote parent with one local subagent child and one external child
    const manager = new StubRemoteManager()
    manager.setLog('mac', 'remote-parent', { id: 'remote-parent', cwd: '/Users/zcl/app', createdAt: 1, delegationDepth: 0 }, [
      { type: 'subagent/catalog', seq: 0, time: 100, data: { version: 3, childId: 'remote-child', childCreatedAt: 50, mode: 'continuable', label: 'worker', name: 'worker' } },
      { type: 'subagent/catalog', seq: 1, time: 101, data: { version: 3, childId: 'remote-external', childCreatedAt: 51, mode: 'external', label: 'ext', name: 'ext-runner' } },
    ])
    manager.setLog('mac', 'remote-child', { id: 'remote-child', cwd: '/Users/zcl/app', createdAt: 2, parentSession: 'remote-parent', origin: 'subagent', delegationDepth: 1 }, [])
    manager.setLog('mac', 'remote-child-2', { id: 'remote-child-2', cwd: '/Users/zcl/app', createdAt: 3, parentSession: 'remote-parent', origin: 'subagent', delegationDepth: 1 }, [])

    const registryPath = join(tempDir, 'mirrors.json')
    const mirror = new RemoteSessionMirror({ manager: manager as unknown as RemoteProjectsManager, ctx: mirrorContext(ctx), pollMs: 0, registryPath })
    cleanups.push(() => { mirror.dispose() })

    // When the operator opens the parent and then syncs a second child appended later
    const opened = await mirror.openMirror('mac', 'remote-parent')
    const childLocalId = mirror.localIdForRemote('mac', 'remote-child') as string
    manager.append('mac', 'remote-parent', { version: 3, childId: 'remote-child-2', childCreatedAt: 60, mode: 'continuable', label: 'reviewer', name: 'reviewer' })
    await mirror.syncNow()
    const child2LocalId = mirror.localIdForRemote('mac', 'remote-child-2') as string

    // Then official getProjections and retained fold handle both yield local mirror ids with external id intact
    const parentSession = sessions.get(opened.sessionId as SessionId)!
    const expectedCatalog = [
      { id: childLocalId, createdAt: 50, mode: 'continuable', label: 'worker', name: 'worker' },
      { id: 'remote-external', createdAt: 51, mode: 'external', label: 'ext', name: 'ext-runner' },
      { id: child2LocalId, createdAt: 60, mode: 'continuable', label: 'reviewer', name: 'reviewer' },
    ]
    expect(childLocalId).not.toBe('remote-child')
    expect(child2LocalId).not.toBe('remote-child-2')
    expect(projections.getProjections(parentSession, ['subagentCatalog']).values.subagentCatalog).toEqual(expectedCatalog)
    expect(subagentCatalogProjectionDefinition.wire.view(catalogHandle.stateOf(parentSession) as Parameters<typeof subagentCatalogProjectionDefinition.wire.view>[0])).toEqual(expectedCatalog)
    expect(sessions.get(childLocalId as SessionId)?.header.parentSession).toBe(opened.sessionId)

    // And onChanged and onEventChanged feeds observed local ids directly from upstream publishView without Proxy wraps
    const catalogFeeds = [
      ...keyEvents.filter(item => item.key === 'subagentCatalog').map(item => item.value as Array<{ id: string }>),
      ...(batchEvents as Array<Array<{ key: string; val: Array<{ id: string }> }>>)
        .flat()
        .filter(change => change.key === 'subagentCatalog')
        .map(change => change.val),
    ]
    expect(catalogFeeds).toContainEqual(expectedCatalog)
    expect(catalogFeeds.length).toBeGreaterThan(0)
    expect(catalogFeeds.flat().map(row => row.id)).not.toContain('remote-child')
    expect(catalogFeeds.flat().map(row => row.id)).not.toContain('remote-child-2')

    // And sessionProjections methods and private Sets kept exact identity and exact registered listeners
    expect(Object.getPrototypeOf(projections)).toBe(proto)
    expect(Reflect.ownKeys(projections)).toEqual(ownKeysBefore)
    for (const method of protoMethods) {
      expect(Reflect.getOwnPropertyDescriptor(proto, method)?.value).toBe(protoMethodRefs.get(method))
    }
    expect(privateSets.listeners).toBe(originalListenersSet)
    expect(privateSets.eventListeners).toBe(originalEventListenersSet)
    expect([...originalListenersSet]).toEqual([externalKeyListener])
    expect([...originalEventListenersSet]).toEqual([externalEventListener])
    offKey()
    offEvent()
    expect(originalListenersSet.size).toBe(0)
    expect(originalEventListenersSet.size).toBe(0)
    expect(durable.get(opened.sessionId)?.events.some(event => event.type === 'subagent/catalog' && (event.data as { childId?: string }).childId === childLocalId)).toBe(true)
  })

  it('operator cleans mirror registry and live session store through real Cordis workspace/session-deleted and api-session/removed events', async () => {
    // Given two mirrored sessions on a real Cordis context
    const { ctx, tempDir } = await bootHost()
    const sessions = ctx.get('sessions') as SessionStore
    const manager = new StubRemoteManager()
    manager.setLog('mac', 's-one', { id: 's-one', cwd: '/Users/zcl/one', createdAt: 1, delegationDepth: 0 }, [])
    manager.setLog('mac', 's-two', { id: 's-two', cwd: '/Users/zcl/two', createdAt: 2, delegationDepth: 0 }, [])
    const registryPath = join(tempDir, 'mirrors.json')
    const mirror = new RemoteSessionMirror({ manager: manager as unknown as RemoteProjectsManager, ctx, pollMs: 0, registryPath })
    cleanups.push(() => { mirror.dispose() })
    const first = await mirror.openMirror('mac', 's-one')
    const second = await mirror.openMirror('mac', 's-two')
    expect(sessions.get(first.sessionId as SessionId)?.header.id).toBe(first.sessionId)
    expect(sessions.get(second.sessionId as SessionId)?.header.id).toBe(second.sessionId)

    // When workspace/session-deleted is dispatched with Cordis parallel (as dsh-workspace announceDeletion does)
    await ctx.parallel('workspace/session-deleted' as never, { sessionIds: [first.sessionId as SessionId] } as never)
    await new Promise<void>(resolve => { setImmediate(resolve) })

    // Then only the deleted mirror leaves the live session store and registry file
    expect(sessions.get(first.sessionId as SessionId)).toBeUndefined()
    expect(sessions.get(second.sessionId as SessionId)?.header.id).toBe(second.sessionId)
    let persisted = JSON.parse(readFileSync(registryPath, 'utf8')) as { sessions: Record<string, unknown> }
    expect(Object.keys(persisted.sessions)).toEqual([second.sessionId])

    // When api-session/removed is emitted for the second mirror localId
    ;(ctx.emit as (...args: unknown[]) => void)('api-session/removed', second.sessionId)

    // Then it too leaves the store and persisted registry
    expect(sessions.get(second.sessionId as SessionId)).toBeUndefined()
    persisted = JSON.parse(readFileSync(registryPath, 'utf8')) as { sessions: Record<string, unknown> }
    expect(Object.keys(persisted.sessions)).toEqual([])
  })
})
