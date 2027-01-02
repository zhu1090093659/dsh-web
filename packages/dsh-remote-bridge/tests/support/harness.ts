
import { Context } from '@deepseek-ai/cordis'
import { BridgeConnection, type BridgeConnectionOptions, type BridgeTransport, type ConnectionAuth, type ConnectionOpsOptions } from '../../src/core/connection.ts'
import { ApprovalRegistry } from '../../src/core/approvals.ts'
import { DeviceRoster } from '../../src/core/devices.ts'
import { RemoteBridgeRegistry } from '../../src/core/extension.ts'
import { inScope, JobRoster, type JobEventLike, type JobEventFilterLike, type JobRegistryFace, type JobViewLike } from '../../src/core/jobs.ts'
import { ModelEffortPreferences } from '../../src/core/model-efforts.ts'
import { BridgeHub } from '../../src/core/hub.ts'
import { createOwnerPeer } from '../../src/core/owner-peer.ts'
import { PairingService } from '../../src/core/pairing.ts'
import { QuestionClaims } from '../../src/core/questions.ts'
import { UiCards } from '../../src/core/ui.ts'
import { SessionMeta, type SessionMetaFaces } from '../../src/core/session-meta.ts'
import { SessionPermissions } from '../../src/core/session-permissions.ts'
import type { LiveActivityNotifier } from '../../src/core/liveactivity.ts'
import type { PushNotifier } from '../../src/core/push.ts'
import type { SquadTransport } from '../../src/core/squads.ts'
import type { TurnEndQuietGate } from '../../src/core/turn-end-quiet.ts'
import { UsageService, type UsageFaces } from '../../src/core/usage.ts'
import type { RelayTierFace } from '../../src/core/connection.ts'
import type { BridgeGateway, GatewayInvokeRequest, GatewayPeer } from '../../src/core/wire.ts'

export interface WireFrame {
  readonly t: string
  readonly [key: string]: unknown
}

export interface RecordedCall {
  readonly namespace: string
  readonly method: string
  readonly args: Readonly<Record<string, unknown>>
  /** The bridge owner peer must cross; a client-supplied peer must never replace it. */
  readonly peer: GatewayPeer
  readonly signal: AbortSignal | undefined
  readonly uplink: AsyncIterable<unknown> | undefined
  readonly uplinkWindow: { readonly maxBytes: number; readonly frameOverheadBytes: number } | undefined
}

export class RecordingTransport implements BridgeTransport {
  readonly sent: string[] = []
  closed: { code: number; reason: string } | undefined
  deflate: boolean | undefined

  send(text: string): void {
    this.sent.push(text)
  }

  frameDeflate(declared: boolean): void {
    this.deflate = declared
  }

  close(code: number, reason: string): void {
    this.closed = { code, reason }
  }

  frames(): WireFrame[] {
    return this.sent.map(text => JSON.parse(text) as WireFrame)
  }

  ofType(kind: string): WireFrame[] {
    return this.frames().filter(frame => frame.t === kind)
  }

  responseTo(id: number): WireFrame | undefined {
    return this.frames().find(frame => frame.t === 'res' && frame.id === id)
  }

  last(): WireFrame | undefined {
    const frames = this.frames()
    return frames[frames.length - 1]
  }
}

export class FakeGateway implements BridgeGateway {
  readonly invocations: RecordedCall[] = []
  readonly streamRequests: RecordedCall[] = []
  handler: (call: RecordedCall) => Promise<unknown> = async () => ({ accepted: true })
  /**
   * Default wait streams end immediately because a real host reports no remaining
   * wait as soon as the subscription attaches.
   */
  follow: (call: RecordedCall) => AsyncIterable<unknown> = (call) => (
    call.method === 'attachWait' ? new ControllableStream().end().iterable() : new ControllableStream().iterable()
  )
  liveClient = false

  hasLiveClient(): boolean {
    return this.liveClient
  }

  invoke(request: GatewayInvokeRequest): Promise<unknown> {
    const call: RecordedCall = { namespace: request.namespace, method: request.method, args: request.args, peer: request.peer, signal: request.signal, uplink: request.uplink, uplinkWindow: request.uplinkWindow }
    this.invocations.push(call)
    return this.handler(call)
  }

  stream(request: GatewayInvokeRequest): Promise<AsyncIterable<unknown>> {
    const call: RecordedCall = { namespace: request.namespace, method: request.method, args: request.args, peer: request.peer, signal: request.signal, uplink: request.uplink, uplinkWindow: request.uplinkWindow }
    this.streamRequests.push(call)
    return Promise.resolve(this.follow(call))
  }

  lastArgs(namespace: string, method: string): Readonly<Record<string, unknown>> | undefined {
    for (let index = this.invocations.length - 1; index >= 0; index -= 1) {
      const call = this.invocations[index]
      if (call?.namespace === namespace && call.method === method) return call.args
    }
    return undefined
  }

  countOf(namespace: string, method: string): number {
    return this.invocations.filter(call => call.namespace === namespace && call.method === method).length
  }
}

/**
 * The structural registry exposes only fenced list and events, so tests cannot
 * assert a scope the host would refuse.
 */
export class FakeJobRegistry implements JobRegistryFace {
  readonly #rows: JobViewLike[] = []
  readonly listeners = new Set<(event: JobEventLike) => void>()
  subscriptions = 0

  readonly events = {
    subscribe: (filter: JobEventFilterLike, listener: (event: JobEventLike) => void): (() => void) => {
      this.subscriptions += 1
      this.listeners.add(listener)
      return () => { this.listeners.delete(listener) }
    },
  }

  set(rows: readonly JobViewLike[]): this {
    this.#rows.splice(0, this.#rows.length, ...rows)
    return this
  }

  add(row: JobViewLike): this {
    this.#rows.push(row)
    return this
  }

  list(caller?: string): readonly JobViewLike[] {
    return this.#rows.filter(row => inScope(row.owner, caller))
  }

  emit(event: JobEventLike): this {
    // Copy listeners because a disposed connection may unsubscribe during this dispatch.
    for (const listener of Array.from(this.listeners)) listener(event)
    return this
  }

  /** Output events move no roster row, so they must not publish a roster frame. */
  emitOutput(id: string, owner: string | undefined, total: number): this {
    const append = { type: 'output', id, total, ...(owner === undefined ? {} : { owner }) }
    return this.emit(append as JobEventLike)
  }
}

export class ControllableStream {
  readonly #queue: unknown[] = []
  readonly #waiters: ((result: IteratorResult<unknown>) => void)[] = []
  #ended = false
  #signal: AbortSignal | undefined

  attach(signal: AbortSignal | undefined): this {
    this.#signal = signal
    signal?.addEventListener('abort', () => { this.end() }, { once: true })
    return this
  }

  get ended(): boolean {
    return this.#ended
  }

  get aborted(): boolean {
    return this.#signal?.aborted === true
  }

  push(frame: unknown): this {
    const waiter = this.#waiters.shift()
    if (waiter !== undefined) waiter({ done: false, value: frame })
    else this.#queue.push(frame)
    return this
  }

  end(): this {
    if (this.#ended) return this
    this.#ended = true
    for (const waiter of this.#waiters.splice(0)) waiter({ done: true, value: undefined })
    return this
  }

  iterable(): AsyncIterable<unknown> {
    return { [Symbol.asyncIterator]: () => this }
  }

  next(): Promise<IteratorResult<unknown>> {
    const queued = this.#queue.shift()
    if (queued !== undefined) return Promise.resolve({ done: false, value: queued })
    if (this.#ended) return Promise.resolve({ done: true, value: undefined })
    return new Promise(resolve => { this.#waiters.push(resolve) })
  }

  return(): Promise<IteratorResult<unknown>> {
    this.end()
    return Promise.resolve({ done: true, value: undefined })
  }
}

export interface ConnectionHarness {
  readonly connection: BridgeConnection
  readonly transport: RecordingTransport
  readonly gateway: FakeGateway
  readonly pairing: PairingService
  readonly roster: DeviceRoster
  readonly approvals: ApprovalRegistry
  readonly ownerPeer: GatewayPeer
  readonly questions: QuestionClaims
  readonly ui: UiCards
  readonly extensions: RemoteBridgeRegistry
  readonly logs: string[]
}

export interface HarnessOptions {
  readonly paired?: boolean
  readonly rosterFile?: string
  readonly roster?: DeviceRoster
  readonly routeCatalog?: () => Record<string, unknown> | undefined
  readonly modelEfforts?: ModelEffortPreferences
  readonly busyEnter?: () => 'queue' | 'steer'
  readonly sessionMeta?: SessionMeta
  readonly permissions?: SessionPermissions
  readonly jobs?: JobRegistryFace
  readonly usage?: UsageService
  readonly jobsFlushMs?: number
  readonly heartbeatMs?: number
  readonly questionIds?: (byteLength: number) => string
  readonly ui?: UiCards
  readonly extensions?: RemoteBridgeRegistry
  readonly questionNow?: () => number
  readonly squads?: SquadTransport
  readonly push?: PushNotifier
  readonly liveClient?: boolean
  readonly liveActivity?: LiveActivityNotifier
  readonly turnEndQuiet?: TurnEndQuietGate
  readonly onPushRegistered?: () => void
  readonly relay?: RelayTierFace
  readonly ops?: ConnectionOpsOptions
  readonly onDeviceRevoked?: (deviceId: string) => void
  readonly lineageOf?: BridgeConnectionOptions['lineageOf']
  readonly now?: () => number
  readonly onDeclare?: (connection: BridgeConnection) => void
  readonly standaloneProviderActive?: () => boolean
  readonly relayScheduleEnabled?: () => boolean
}

/**
 * The default path is never written, preserving the empty preference state that
 * existing suites assume.
 */
function effortTableOf(): ModelEffortPreferences {
  return new ModelEffortPreferences({ file: '/tmp/dsh-remote-bridge-test/not-loaded-efforts.json' })
}

function metaOf(options: HarnessOptions, log: (message: string) => void): SessionMeta {
  return options.sessionMeta ?? new SessionMeta(() => ({}), () => Date.now(), log)
}

export interface TitlesDouble {
  readonly faces: SessionMetaFaces
  readonly reads: string[]
}

export function titlesDouble(table: Record<string, string>, live: readonly string[] = Object.keys(table)): TitlesDouble {
  const reads: string[] = []
  return {
    reads,
    faces: {
      sessions: { get: id => (live.includes(id) ? { id } : undefined) },
      titles: {
        get: session => {
          reads.push(session.id)
          const title = table[session.id]
          return title === undefined ? undefined : { title }
        },
      },
    },
  }
}

export function usageOf(options: HarnessOptions, log: (message: string) => void, faces: () => UsageFaces = () => ({})): UsageService {
  return options.usage ?? new UsageService({ faces, now: () => Date.now(), log })
}

export function uiOf(options: HarnessOptions): UiCards {
  return options.ui ?? new UiCards()
}

function jobsOf(options: HarnessOptions, log: (message: string) => void): JobRoster {
  const registry = options.jobs
  return new JobRoster({
    faces: () => ({ jobs: registry }),
    log,
    ...(options.jobsFlushMs === undefined ? {} : { flushMs: options.jobsFlushMs }),
  })
}

export function makeConnection(options: HarnessOptions = {}): ConnectionHarness {
  const transport = new RecordingTransport()
  const gateway = new FakeGateway()
  gateway.liveClient = options.liveClient === true
  const pairing = new PairingService()
  const roster = options.roster ?? new DeviceRoster({ file: options.rosterFile ?? '/tmp/dsh-remote-bridge-test/not-loaded.json' })
  const modelEfforts = options.modelEfforts ?? effortTableOf()
  const approvals = new ApprovalRegistry()
  const logs: string[] = []
  const ownerPeer = createOwnerPeer(new Context())
  const questions = new QuestionClaims({
    gateway,
    peer: ownerPeer,
    log: message => { logs.push(message) },
    ...(options.questionIds === undefined ? {} : { random: options.questionIds }),
    ...(options.questionNow === undefined ? {} : { now: options.questionNow }),
  })
  const extensions = options.extensions ?? new RemoteBridgeRegistry()
  const settings: BridgeConnectionOptions = {
    extensions,
    gateway,
    pairing,
    roster,
    modelEfforts,
    ...(options.busyEnter === undefined ? {} : { busyEnter: options.busyEnter }),
    approvals,
    questions,
    ui: uiOf(options),
    sessionMeta: metaOf(options, message => { logs.push(message) }),
    permissions: options.permissions ?? new SessionPermissions(() => ({}), message => { logs.push(message) }),
    jobs: jobsOf(options, message => { logs.push(message) }),
    usage: usageOf(options, message => { logs.push(message) }),
    ownerPeer,
    ...(options.squads === undefined ? {} : { squads: options.squads }),
    ...(options.push === undefined ? {} : { push: options.push }),
    ...(options.liveActivity === undefined ? {} : { liveActivity: options.liveActivity }),
    ...(options.turnEndQuiet === undefined ? {} : { turnEndQuiet: options.turnEndQuiet }),
    ...(options.onPushRegistered === undefined ? {} : { onPushRegistered: options.onPushRegistered }),
    ...(options.relay === undefined ? {} : { relay: options.relay }),
    ...(options.onDeclare === undefined ? {} : { onDeclare: options.onDeclare }),
    ...(options.standaloneProviderActive === undefined ? {} : { standaloneProviderActive: options.standaloneProviderActive }),
    ...(options.relayScheduleEnabled === undefined ? {} : { relayScheduleEnabled: options.relayScheduleEnabled }),
    ...(options.ops === undefined ? {} : { ops: options.ops }),
    ...(options.onDeviceRevoked === undefined ? {} : { onDeviceRevoked: options.onDeviceRevoked }),
    ...(options.lineageOf === undefined ? {} : { lineageOf: options.lineageOf }),
    now: options.now ?? (() => Date.now()),
    clientTimeZone: () => 'Asia/Shanghai',
    log: (message: string) => { logs.push(message) },
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
  }
  const auth: ConnectionAuth | undefined = options.paired === true ? { deviceId: 'dev_harness' } : undefined
  const connection = new BridgeConnection(settings, transport, auth)
  return { connection, transport, gateway, pairing, roster, approvals, ownerPeer, questions, ui: settings.ui, extensions, logs }
}

export function requestFrame(id: number, method: string, payload: Record<string, unknown> = {}): string {
  return JSON.stringify({ t: 'req', id, m: method, p: payload })
}

export async function settle(rounds = 50): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve()
}

/**
 * Queue a timer behind the roster's coalescing timer so the helper resumes after
 * that flush; this orders work without waiting for a duration.
 */
export async function settleJobs(): Promise<void> {
  await new Promise<void>(resolve => { setTimeout(resolve, 0) })
}

/**
 * Yield one deterministic event-loop turn for events Node emits after the turn
 * that caused them.
 */
export async function nextTurn(): Promise<void> {
  await new Promise<void>(resolve => { setImmediate(resolve) })
}

export interface HubHarness {
  readonly hub: BridgeHub
  readonly connection: BridgeConnection
  readonly transport: RecordingTransport
  readonly gateway: FakeGateway
  readonly pairing: PairingService
  readonly roster: DeviceRoster
  readonly approvals: ApprovalRegistry
  readonly ownerPeer: GatewayPeer
  readonly questions: QuestionClaims
  readonly ui: UiCards
  readonly extensions: RemoteBridgeRegistry
  readonly logs: string[]
}

export function makeHub(options: HarnessOptions = {}): HubHarness {
  const bare = makeBareHub(options)
  const transport = new RecordingTransport()
  const connection = bare.hub.attach(transport, options.paired === false ? undefined : { deviceId: 'dev_harness' })
  return { ...bare, connection, transport }
}

export interface BareHubHarness {
  readonly hub: BridgeHub
  readonly gateway: FakeGateway
  readonly pairing: PairingService
  readonly roster: DeviceRoster
  readonly approvals: ApprovalRegistry
  readonly ownerPeer: GatewayPeer
  readonly questions: QuestionClaims
  readonly ui: UiCards
  readonly extensions: RemoteBridgeRegistry
  readonly logs: string[]
}

export function makeBareHub(options: HarnessOptions = {}): BareHubHarness {
  const gateway = new FakeGateway()
  gateway.liveClient = options.liveClient === true
  const approvals = new ApprovalRegistry()
  const logs: string[] = []
  const ownerPeer = createOwnerPeer(new Context())
  const questions = new QuestionClaims({
    gateway,
    peer: ownerPeer,
    log: message => { logs.push(message) },
    ...(options.questionIds === undefined ? {} : { random: options.questionIds }),
    ...(options.questionNow === undefined ? {} : { now: options.questionNow }),
  })
  const extensions = options.extensions ?? new RemoteBridgeRegistry()
  const ui = uiOf(options)
  const pairing = new PairingService()
  const roster = options.roster ?? new DeviceRoster({ file: options.rosterFile ?? '/tmp/dsh-remote-bridge-test/not-loaded.json' })
  const hub = new BridgeHub({
    extensions,
    gateway,
    pairing,
    roster,
    ...(options.routeCatalog === undefined ? {} : { routeCatalog: options.routeCatalog }),
    modelEfforts: options.modelEfforts ?? effortTableOf(),
    approvals,
    questions,
    ui,
    sessionMeta: metaOf(options, message => { logs.push(message) }),
    permissions: options.permissions ?? new SessionPermissions(() => ({}), message => { logs.push(message) }),
    jobs: jobsOf(options, message => { logs.push(message) }),
    usage: usageOf(options, message => { logs.push(message) }),
    ownerPeer,
    ...(options.squads === undefined ? {} : { squads: options.squads }),
    ...(options.push === undefined ? {} : { push: options.push }),
    ...(options.liveActivity === undefined ? {} : { liveActivity: options.liveActivity }),
    ...(options.turnEndQuiet === undefined ? {} : { turnEndQuiet: options.turnEndQuiet }),
    ...(options.onPushRegistered === undefined ? {} : { onPushRegistered: options.onPushRegistered }),
    ...(options.relay === undefined ? {} : { relay: options.relay }),
    ...(options.ops === undefined ? {} : { ops: options.ops }),
    ...(options.onDeviceRevoked === undefined ? {} : { onDeviceRevoked: options.onDeviceRevoked }),
    ...(options.lineageOf === undefined ? {} : { lineageOf: options.lineageOf }),
    now: () => Date.now(),
    clientTimeZone: () => undefined,
    log: (message: string) => { logs.push(message) },
  })
  return { hub, gateway, pairing, roster, approvals, ownerPeer, questions, ui, extensions, logs }
}

export function answerOf(harness: { readonly transport: RecordingTransport }, id: number): { ok: boolean; r?: unknown; e?: { code: string; msg: string } } {
  const frame = harness.transport.responseTo(id)
  if (frame === undefined) throw new Error(`no response for request ${id}`)
  const { ok, r, e } = frame as unknown as { ok: boolean; r?: unknown; e?: { code: string; msg: string } }
  return e === undefined ? { ok, r } : { ok, e }
}
