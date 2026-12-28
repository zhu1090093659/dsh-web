import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { ApprovalRegistry } from '../src/core/approvals.ts'
import { BridgeConnection } from '../src/core/connection.ts'
import { DeviceRoster } from '../src/core/devices.ts'
import { BridgeHub } from '../src/core/hub.ts'
import { JobRoster } from '../src/core/jobs.ts'
import { ModelEffortPreferences } from '../src/core/model-efforts.ts'
import { createOwnerPeer } from '../src/core/owner-peer.ts'
import { PairingService } from '../src/core/pairing.ts'
import {
  CAP_TERMINAL,
  KNOWN_METHODS,
  METHOD_CAPABILITY,
  METHOD_TERMINAL_ATTACH,
  METHOD_TERMINAL_CLOSE,
  METHOD_TERMINAL_CREATE,
  METHOD_TERMINAL_DETACH,
  METHOD_TERMINAL_HAND_BACK,
  METHOD_TERMINAL_INPUT,
  METHOD_TERMINAL_LIST,
  METHOD_TERMINAL_RENAME,
  METHOD_TERMINAL_SHELLS,
  MINOR,
  SERVED_CAPABILITIES,
  TOPIC_TERMINAL_FRAME,
} from '../src/core/protocol.ts'
import {
  CODE_TERMINAL_ATTACHMENT_LIMIT,
  CODE_TERMINAL_INPUT_OVERFLOW,
  CODE_TERMINAL_NOT_ATTACHED,
  CODE_TERMINAL_UNAVAILABLE,
  TERMINAL_INPUT_COMMAND_BURST,
  TERMINAL_MAX_ATTACHMENTS,
  TERMINAL_UPLINK_MAX_BYTES,
} from '../src/core/terminal.ts'
import { wireArgs, type BridgeGateway } from '../src/core/wire.ts'
import { QuestionClaims } from '../src/core/questions.ts'
import { SessionMeta } from '../src/core/session-meta.ts'
import { SessionPermissions } from '../src/core/session-permissions.ts'
import { UsageService } from '../src/core/usage.ts'
import { UiCards } from '../src/core/ui.ts'
import {
  answerOf,
  ControllableStream,
  FakeGateway,
  RecordingTransport,
  requestFrame,
  settle,
} from './support/harness.ts'

interface ClientBundle {
  readonly connection: BridgeConnection
  readonly transport: RecordingTransport
  readonly gateway: BridgeGateway
  readonly logs: string[]
  rpc(id: number, method: string, payload?: Record<string, unknown>): Promise<{ ok: boolean; r?: unknown; e?: { code: string; msg: string } }>
  frames(type?: string): Array<Record<string, unknown>>
}

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
})

function createClient(gateway: BridgeGateway, options: { paired?: boolean; now?: () => number; hasEndpoint?: (endpoint: string) => boolean } = {}): ClientBundle {
  const transport = new RecordingTransport()
  const logs: string[] = []
  const now = options.now ?? (() => Date.now())
  const log = (message: string): void => { logs.push(message) }
  const ownerPeer = createOwnerPeer(new Context())
  const connection = new BridgeConnection({
    gateway,
    pairing: new PairingService(),
    roster: new DeviceRoster({ file: '/tmp/dsh-remote-bridge-terminal-test/not-loaded.json' }),
    approvals: new ApprovalRegistry(),
    questions: new QuestionClaims({ gateway, peer: ownerPeer, log }),
    ui: new UiCards(),
    jobs: new JobRoster({ faces: () => ({}), log }),
    sessionMeta: new SessionMeta(() => ({}), now, log),
    permissions: new SessionPermissions(() => ({}), log),
    modelEfforts: new ModelEffortPreferences({ file: '/tmp/dsh-remote-bridge-terminal-test/efforts.json' }),
    usage: new UsageService({ faces: () => ({}), now, log }),
    ownerPeer,
    now,
    clientTimeZone: () => 'Asia/Shanghai',
    log,
    ...(options.hasEndpoint === undefined ? {} : { ops: { hasEndpoint: options.hasEndpoint } }),
  }, transport, options.paired === false ? undefined : { deviceId: 'dev_terminal_test' })
  cleanups.push(() => connection.dispose())
  const client: ClientBundle = {
    connection,
    transport,
    gateway,
    logs,
    rpc: async (id, method, payload = {}) => {
      await connection.handleText(requestFrame(id, method, payload))
      return answerOf({ transport }, id)
    },
    frames: type => transport.ofType('ev')
      .filter(frame => frame.m === TOPIC_TERMINAL_FRAME)
      .map(frame => frame.p as Record<string, unknown>)
      .filter(payload => type === undefined || payload.type === type),
  }
  return client
}

async function openClient(
  gateway: BridgeGateway = new FakeGateway(),
  options: { paired?: boolean; now?: () => number; hasEndpoint?: (endpoint: string) => boolean; cap?: boolean } = {},
): Promise<ClientBundle> {
  const client = createClient(gateway, options)
  await client.rpc(1, 'hello', { proto: 1, cap: options.cap === false ? [] : [CAP_TERMINAL] })
  client.transport.sent.length = 0
  return client
}

const TERMINAL_METHODS = [
  METHOD_TERMINAL_LIST,
  METHOD_TERMINAL_SHELLS,
  METHOD_TERMINAL_CREATE,
  METHOD_TERMINAL_ATTACH,
  METHOD_TERMINAL_INPUT,
  METHOD_TERMINAL_DETACH,
  METHOD_TERMINAL_CLOSE,
  METHOD_TERMINAL_RENAME,
  METHOD_TERMINAL_HAND_BACK,
] as const

function infoFor(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, title: id, shell: { path: '/bin/zsh', args: [], name: 'zsh' }, cwd: '/work',
    cols: 80, rows: 24, state: 'running', exitCode: null, origin: 'user', control: 'user', ...overrides,
  }
}

interface HostAttachment {
  readonly call: import('./support/harness.ts').RecordedCall
  readonly downlink: ControllableStream
  readonly received: Array<Record<string, unknown>>
  uplinkDone: boolean
  returnCount: number
  sequenceError: string | undefined
  outSeq: number
}

class HostTerminalsSim {
  readonly attachments: HostAttachment[] = []
  readonly closedIds: string[] = []
  readonly renamed: Array<{ id: string; title: string }> = []
  readonly handBacks: Array<{ id: string; confirmed: boolean }> = []
  readonly createdRequests: Array<Record<string, unknown>> = []
  readonly processesKilled: string[] = []
  readonly roster: Record<string, unknown[]> = {}
  manualUplink = false
  environmentLimits = { cwd: '/work', maxInputBytes: 64 * 1024, maxBufferedBytes: 2 * 1024 * 1024, maxCols: 500, maxRows: 200, scrollback: 1000 }
  handBackOutcome = 'returned'
  createFailure: { code: string; message: string } | undefined

  constructor(readonly gateway: FakeGateway) {
    gateway.follow = call => this.openStream(call)
    gateway.handler = async (call) => {
      if (call.namespace === 'session' && call.method === 'list') {
        return { items: [{ sessionId: 's1' }, { sessionId: 's2' }] }
      }
      if (call.namespace !== 'terminal') return { ok: true }
      switch (call.method) {
        case 'list': {
          const sessionId = (call.args as { sessionId?: string }).sessionId
          return this.roster[sessionId ?? ''] ?? []
        }
        case 'environment': return this.environmentLimits
        case 'shells': return [{ path: '/bin/zsh', args: [], name: 'zsh' }, { path: '/bin/bash', args: [], name: 'bash' }]
        case 'create': {
          const req = (call.args as { request: Record<string, unknown> }).request
          this.createdRequests.push(req)
          if (this.createFailure !== undefined) throw Object.assign(new Error(this.createFailure.message), { code: this.createFailure.code })
          return infoFor(String(req.id), { cols: req.cols, rows: req.rows })
        }
        case 'close': {
          const { id } = call.args as { id: string }
          this.closedIds.push(id)
          this.processesKilled.push(id)
          for (const att of this.attachments) if (att.call.args.id === id) att.downlink.end()
          return undefined
        }
        case 'rename': {
          const { id, title } = call.args as { id: string; title: string }
          this.renamed.push({ id, title })
          return undefined
        }
        case 'handBack': {
          const { id, confirmed } = call.args as { id: string; confirmed: boolean }
          this.handBacks.push({ id, confirmed })
          return this.handBackOutcome
        }
        default: throw Object.assign(new Error('unexpected terminal method ' + call.method), { code: 'gateway/invocation-unavailable' })
      }
    }
    cleanups.push(() => {
      for (const att of this.attachments) att.downlink.end()
    })
  }

  private openStream(call: import('./support/harness.ts').RecordedCall): AsyncIterable<unknown> {
    const downlink = new ControllableStream()
    downlink.attach(call.signal)
    const att: HostAttachment = {
      call, downlink, received: [], uplinkDone: false, returnCount: 0, sequenceError: undefined, outSeq: 0,
    }
    this.attachments.push(att)
    const iterator = call.uplink?.[Symbol.asyncIterator]()
    if (iterator !== undefined && !this.manualUplink) void this.consumeUplink(att, iterator)
    return {
      [Symbol.asyncIterator]() {
        return {
          next: () => downlink.next(),
          return: async () => {
            att.returnCount += 1
            downlink.end()
            return { done: true as const, value: undefined }
          },
        }
      },
    }
  }

  private async consumeUplink(att: HostAttachment, iterator: AsyncIterator<unknown>): Promise<void> {
    let expected = 1
    try {
      for (;;) {
        const step = await iterator.next()
        if (step.done === true) break
        const item = step.value as Record<string, unknown>
        if (item.sequence !== expected) {
          att.sequenceError = 'expected sequence ' + String(expected) + ', got ' + String(item.sequence)
          att.downlink.end()
          break
        }
        expected += 1
        att.received.push(item)
        if (item.type === 'write') {
          att.outSeq += 1
          att.downlink.push({ type: 'output', sequence: att.outSeq, data: String(item.data) })
        }
        att.downlink.push({ type: 'ack', sequence: item.sequence })
      }
    } finally {
      att.uplinkDone = true
    }
  }

  emitSnapshot(att: HostAttachment, screen = '$ ', writable = true): void {
    const info = infoFor(String(att.call.args.id))
    att.downlink.push({
      type: 'snapshot', sequence: 0, screen, info, writable,
      ...(att.call.uplinkWindow === undefined ? {} : { inputWindow: att.call.uplinkWindow }),
    })
  }
}

describe('terminal.v1 protocol surface, gating and WIRE_TABLE exactness', () => {
  it('operator registers terminal.v1 capability, 9 methods and exact WIRE_TABLE rows without bumping minor past 23', () => {
    // Given the host and client fixtures for: registers terminal.v1 capability, 9 methods and exact WIRE_TABLE rows without bumping minor past 23
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    expect(MINOR).toBe(23)
    expect(SERVED_CAPABILITIES).toContain(CAP_TERMINAL)
    expect(TOPIC_TERMINAL_FRAME).toBe('terminal.frame')
    for (const method of TERMINAL_METHODS) {
      expect(KNOWN_METHODS.has(method)).toBe(true)
      expect(METHOD_CAPABILITY.get(method)).toBe(CAP_TERMINAL)
    }
    expect(wireArgs('terminal', 'list', { sessionId: 's1', id: 't1', agentId: 's1' })).toEqual({ sessionId: 's1' })
    expect(wireArgs('terminal', 'shells', { agentId: 's1', sessionId: 's1', extra: 1 })).toEqual({ agentId: 's1' })
    expect(wireArgs('terminal', 'create', { agentId: 's1', request: { id: 't1', cols: 80, rows: 24 }, cols: 999 })).toEqual({
      agentId: 's1', request: { id: 't1', cols: 80, rows: 24 },
    })
    expect(wireArgs('terminal', 'attach', { agentId: 's1', id: 't1', data: 'x' })).toEqual({ agentId: 's1', id: 't1' })
    expect(wireArgs('terminal', 'close', { agentId: 's1', id: 't1', confirmed: true })).toEqual({ agentId: 's1', id: 't1' })
    expect(wireArgs('terminal', 'rename', { agentId: 's1', id: 't1', title: 'Build', extra: 1 })).toEqual({ agentId: 's1', id: 't1', title: 'Build' })
    expect(wireArgs('terminal', 'handBack', { agentId: 's1', id: 't1', confirmed: false })).toEqual({ agentId: 's1', id: 't1', confirmed: false })
    expect(wireArgs('terminal', 'environment', { agentId: 's1' })).toEqual({ agentId: 's1' })
  })

  it('operator refuses every terminal method with unknown-method and zero host RPCs when capability is undeclared', async () => {

    // Given the host and client fixtures for: refuses every terminal method with unknown-method and zero host RPCs when capability is undeclared

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const client = await openClient(new FakeGateway(), { cap: false })
    for (let i = 0; i < TERMINAL_METHODS.length; i += 1) {
      const answer = await client.rpc(100 + i, TERMINAL_METHODS[i], { sessionId: 's1', agentId: 's1', id: 't1', data: 'x' })
      expect(answer.ok).toBe(false)
      expect(answer.e?.code).toBe('unknown-method')
    }
    expect((client.gateway as FakeGateway).invocations).toHaveLength(0)
    expect((client.gateway as FakeGateway).streamRequests).toHaveLength(0)
  })

  it('operator refuses unpaired clients declaring terminal.v1 before any host call', async () => {

    // Given the host and client fixtures for: refuses unpaired clients declaring terminal.v1 before any host call

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const client = await openClient(new FakeGateway(), { paired: false })
    for (let i = 0; i < TERMINAL_METHODS.length; i += 1) {
      const answer = await client.rpc(100 + i, TERMINAL_METHODS[i], { sessionId: 's1', id: 't1', data: 'x' })
      expect(answer.e?.code).toBe('unpaired')
    }
    expect((client.gateway as FakeGateway).invocations).toHaveLength(0)
    expect((client.gateway as FakeGateway).streamRequests).toHaveLength(0)
  })

  it('operator answers terminal-unavailable when the host terminal service is not mounted, with zero RPCs', async () => {

    // Given the host and client fixtures for: answers terminal-unavailable when the host terminal service is not mounted, with zero RPCs

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway, { hasEndpoint: endpoint => !endpoint.startsWith('terminal/') })
    const cases: Array<[string, Record<string, unknown>]> = [
      [METHOD_TERMINAL_LIST, { sessionId: 's1' }],
      [METHOD_TERMINAL_SHELLS, { agentId: 's1' }],
      [METHOD_TERMINAL_CREATE, { agentId: 's1', id: 't1', cols: 80, rows: 24 }],
      [METHOD_TERMINAL_ATTACH, { agentId: 's1', id: 't1' }],
      [METHOD_TERMINAL_CLOSE, { agentId: 's1', id: 't1' }],
      [METHOD_TERMINAL_RENAME, { agentId: 's1', id: 't1', title: 'A' }],
      [METHOD_TERMINAL_HAND_BACK, { agentId: 's1', id: 't1' }],
    ]
    for (let i = 0; i < cases.length; i += 1) {
      const [method, payload] = cases[i]
      const answer = await client.rpc(50 + i, method, payload)
      expect(answer.e?.code).toBe(CODE_TERMINAL_UNAVAILABLE)
    }
    expect(gateway.invocations).toHaveLength(0)
    expect(gateway.streamRequests).toHaveLength(0)
  })

  it('operator maps endpoint-unavailable gateway failures to terminal-unavailable and keeps host business codes', async () => {

    // Given the host and client fixtures for: maps endpoint-unavailable gateway failures to terminal-unavailable and keeps host business codes

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    gateway.handler = async () => { throw Object.assign(new Error('no endpoint'), { code: 'gateway/invocation-unavailable' }) }
    const unavailable = await client.rpc(2, METHOD_TERMINAL_SHELLS, { agentId: 's1' })
    expect(unavailable.e?.code).toBe(CODE_TERMINAL_UNAVAILABLE)

    gateway.handler = async () => { throw Object.assign(new Error('Session terminal limit reached'), { code: 'terminal/limit-reached' }) }
    const limited = await client.rpc(3, METHOD_TERMINAL_CREATE, { agentId: 's1', id: 't-limit', cols: 80, rows: 24 })
    expect(limited.e?.code).toBe('terminal/limit-reached')
  })
})

describe('terminal unary Remote methods and idempotency', () => {
  it('operator forwards list/shells/create/rename/handBack with exact flat WIRE_TABLE args and owner peer', async () => {
    // Given the host and client fixtures for: forwards list/shells/create/rename/handBack with exact flat WIRE_TABLE args and owner peer
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    const sim = new HostTerminalsSim(gateway)
    sim.roster.s1 = [infoFor('t1')]

    const listed = await client.rpc(10, METHOD_TERMINAL_LIST, { sessionId: 's1', peer: { principal: { kind: 'client' } } })
    expect(listed.ok).toBe(true)
    expect(listed.r).toEqual([infoFor('t1')])
    expect(gateway.lastArgs('terminal', 'list')).toEqual({ sessionId: 's1' })

    const shells = await client.rpc(11, METHOD_TERMINAL_SHELLS, { sessionId: 's1' })
    expect(shells.ok).toBe(true)
    expect(shells.r).toEqual([
      { path: '/bin/zsh', args: [], name: 'zsh' },
      { path: '/bin/bash', args: [], name: 'bash' },
    ])
    expect(gateway.lastArgs('terminal', 'shells')).toEqual({ agentId: 's1' })

    const created = await client.rpc(12, METHOD_TERMINAL_CREATE, { agentId: 's1', id: 'term-1', cols: 100, rows: 30, shellPath: '/bin/zsh', extra: 'drop-me' })
    expect(created.ok).toBe(true)
    expect(gateway.lastArgs('terminal', 'create')).toEqual({
      agentId: 's1', request: { id: 'term-1', cols: 100, rows: 30, shellPath: '/bin/zsh' },
    })
    expect(sim.createdRequests).toHaveLength(1)

    const renamed = await client.rpc(13, METHOD_TERMINAL_RENAME, { sessionId: 's1', id: 'term-1', title: 'Build shell' })
    expect(renamed).toEqual({ ok: true, r: { ok: true } })
    expect(gateway.lastArgs('terminal', 'rename')).toEqual({ agentId: 's1', id: 'term-1', title: 'Build shell' })
    expect(sim.renamed).toEqual([{ id: 'term-1', title: 'Build shell' }])

    sim.handBackOutcome = 'needs-confirmation'
    const handed = await client.rpc(14, METHOD_TERMINAL_HAND_BACK, { sessionId: 's1', id: 'term-1', confirmed: true })
    expect(handed).toEqual({ ok: true, r: 'needs-confirmation' })
    expect(gateway.lastArgs('terminal', 'handBack')).toEqual({ agentId: 's1', id: 'term-1', confirmed: true })
    expect(sim.handBacks).toEqual([{ id: 'term-1', confirmed: true }])

    for (const call of [...gateway.invocations, ...gateway.streamRequests]) {
      expect(call.peer?.principal).toEqual({ kind: 'owner' })
    }
  })

  it('operator coalesces concurrent create with the same id, is idempotent across sequential calls and never blind-retries', async () => {

    // Given the host and client fixtures for: coalesces concurrent create with the same id, is idempotent across sequential calls and never blind-retries

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const createdIds: string[] = []
    gateway.handler = async (call) => {
      if (call.namespace === 'session' && call.method === 'list') return { items: [{ sessionId: 's1' }] }
      if (call.namespace === 'terminal' && call.method === 'create') {
        await gate
        const req = (call.args as { request: { id: string } }).request
        createdIds.push(req.id)
        return infoFor(req.id)
      }
      throw new Error('unexpected call ' + call.namespace + '/' + call.method)
    }

    const p1 = client.rpc(20, METHOD_TERMINAL_CREATE, { sessionId: 's1', id: 'same-id', cols: 80, rows: 24 })
    const p2 = client.rpc(21, METHOD_TERMINAL_CREATE, { sessionId: 's1', id: 'same-id', cols: 80, rows: 24 })
    await settle(30)
    expect(gateway.countOf('terminal', 'create')).toBe(1)
    release()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.r).toEqual(infoFor('same-id'))
    expect(r2.r).toEqual(infoFor('same-id'))
    expect(createdIds).toEqual(['same-id'])

    const r3 = await client.rpc(22, METHOD_TERMINAL_CREATE, { sessionId: 's1', id: 'same-id', cols: 80, rows: 24 })
    expect(r3.r).toEqual(infoFor('same-id'))
    expect(createdIds).toEqual(['same-id', 'same-id'])

    gateway.handler = async (call) => {
      if (call.namespace === 'session' && call.method === 'list') return { items: [{ sessionId: 's1' }] }
      throw Object.assign(new Error('activation unavailable'), { code: 'gateway/service-unavailable' })
    }
    const failed = await client.rpc(23, METHOD_TERMINAL_CREATE, { sessionId: 's1', id: 'fail-once', cols: 80, rows: 24 })
    expect(failed.ok).toBe(false)
    expect(failed.e?.code).toBe('gateway/service-unavailable')
    expect(gateway.countOf('terminal', 'create')).toBe(3)
  })

  it('operator validates unary payloads before touching host endpoints', async () => {

    // Given the host and client fixtures for: validates unary payloads before touching host endpoints

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    const sim = new HostTerminalsSim(gateway)
    expect((await client.rpc(30, METHOD_TERMINAL_CREATE, { agentId: 's1', id: 'bad id', cols: 80, rows: 24 })).e?.code).toBe('invalid-args')
    expect((await client.rpc(31, METHOD_TERMINAL_CREATE, { agentId: 's1', id: 'ok', cols: 1, rows: 24 })).e?.code).toBe('invalid-args')
    expect((await client.rpc(32, METHOD_TERMINAL_CREATE, { agentId: 's1', id: 'ok', cols: 80, rows: 0 })).e?.code).toBe('invalid-args')
    expect((await client.rpc(33, METHOD_TERMINAL_RENAME, { agentId: 's1', id: 'ok', title: '   ' })).e?.code).toBe('invalid-args')
    expect((await client.rpc(34, METHOD_TERMINAL_RENAME, { agentId: 's1', id: 'ok', title: 'x'.repeat(121) })).e?.code).toBe('invalid-args')
    expect((await client.rpc(35, METHOD_TERMINAL_HAND_BACK, { agentId: 's1', id: 'ok', confirmed: 'yes' })).e?.code).toBe('invalid-args')
    expect(sim.createdRequests).toHaveLength(0)
    expect(sim.renamed).toHaveLength(0)
    expect(sim.handBacks).toHaveLength(0)
  })
})

describe('terminal.v1 duplex attach/input/ack/frame and directional delivery', () => {
  it('operator opens a gateway stream with uplink + inputWindow, streams snapshot/output/ack and sequences inputs consecutively from 1', async () => {
    // Given the host and client fixtures for: opens a gateway stream with uplink + inputWindow, streams snapshot/output/ack and sequences inputs consecutively from 1
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    const sim = new HostTerminalsSim(gateway)
    const attached = await client.rpc(10, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't1' })
    expect(attached).toEqual({ ok: true, r: { ok: true, attached: true, id: 't1', sessionId: 's1' } })

    const att = sim.attachments[0]
    expect(sim.attachments).toHaveLength(1)
    const streamReq = gateway.streamRequests[0]
    expect(streamReq.args).toEqual({ agentId: 's1', id: 't1' })
    expect(streamReq.uplink).toHaveProperty('next')
    expect(streamReq.uplinkWindow).toEqual({ maxBytes: TERMINAL_UPLINK_MAX_BYTES, frameOverheadBytes: expect.any(Number) })
    expect(streamReq.signal?.aborted).toBe(false)

    sim.emitSnapshot(att, '$ echo ready', true)
    await settle(20)
    const snapshots = client.frames('snapshot')
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]).toMatchObject({
      id: 't1', sessionId: 's1', type: 'snapshot', screen: '$ echo ready', writable: true,
      inputWindow: { maxBytes: TERMINAL_UPLINK_MAX_BYTES },
    })

    expect(await client.rpc(11, METHOD_TERMINAL_INPUT, { id: 't1', type: 'write', data: 'ls\n', typed: true, sequence: 1 })).toEqual({
      ok: true, r: { ok: true, sequence: 1, clientSequence: 1 },
    })
    expect(await client.rpc(12, METHOD_TERMINAL_INPUT, { id: 't1', data: 'sensitive-password-value\n', sequence: 2 })).toEqual({
      ok: true, r: { ok: true, sequence: 2, clientSequence: 2 },
    })
    expect(await client.rpc(13, METHOD_TERMINAL_INPUT, { id: 't1', type: 'resize', cols: 120, rows: 40, sequence: 3 })).toEqual({
      ok: true, r: { ok: true, sequence: 3, clientSequence: 3 },
    })
    await settle(20)

    expect(att.sequenceError).toBeUndefined()
    expect(att.received).toEqual([
      { type: 'write', sequence: 1, data: 'ls\n', typed: true },
      { type: 'write', sequence: 2, data: 'sensitive-password-value\n' },
      { type: 'resize', sequence: 3, cols: 120, rows: 40 },
    ])
    expect(client.frames('ack').map(a => ({ sequence: a.sequence, clientSequence: a.clientSequence }))).toEqual([
      { sequence: 1, clientSequence: 1 },
      { sequence: 2, clientSequence: 2 },
      { sequence: 3, clientSequence: 3 },
    ])
    expect(client.frames('output').map(f => f.data)).toEqual(['ls\n', 'sensitive-password-value\n'])

    const joinedLogs = client.logs.join('\n')
    expect(joinedLogs).not.toContain('sensitive-password-value')
    expect(joinedLogs).not.toContain('ls\n')
    expect(joinedLogs).not.toContain('$ echo ready')
  })

  it('operator absorbs duplicate client sequences idempotently without re-typing or killing the stream', async () => {

    // Given the host and client fixtures for: absorbs duplicate client sequences idempotently without re-typing or killing the stream

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    const sim = new HostTerminalsSim(gateway)
    await client.rpc(10, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't1' })
    const att = sim.attachments[0]

    expect((await client.rpc(11, METHOD_TERMINAL_INPUT, { id: 't1', data: 'echo hi\n', sequence: 5 })).ok).toBe(true)
    const dup = await client.rpc(12, METHOD_TERMINAL_INPUT, { id: 't1', data: 'echo hi\n', sequence: 5 })
    expect(dup).toEqual({ ok: true, r: { ok: true, duplicate: true, sequence: 5 } })
    const dupOlder = await client.rpc(13, METHOD_TERMINAL_INPUT, { id: 't1', data: 'other', sequence: 3 })
    expect(dupOlder.ok).toBe(true)
    expect(dupOlder.r).toMatchObject({ duplicate: true })
    await settle(20)

    expect(att.received).toEqual([{ type: 'write', sequence: 1, data: 'echo hi\n' }])
    expect(att.sequenceError).toBeUndefined()
    expect(att.downlink.ended).toBe(false)
  })

  it('operator delivers terminal.frame ONLY to the owning connection, never to other paired clients or broadcasts', async () => {

    // Given the host and client fixtures for: delivers terminal.frame ONLY to the owning connection, never to other paired clients or broadcasts

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const sim = new HostTerminalsSim(gateway)
    const hub = new BridgeHub({
      gateway,
      pairing: new PairingService(),
      roster: new DeviceRoster({ file: '/tmp/dsh-remote-bridge-terminal-test/not-loaded.json' }),
      approvals: new ApprovalRegistry(),
      questions: new QuestionClaims({ gateway, peer: createOwnerPeer(new Context()), log: () => {} }),
      ui: new UiCards(),
      jobs: new JobRoster({ faces: () => ({}), log: () => {} }),
      sessionMeta: new SessionMeta(() => ({}), Date.now, () => {}),
      permissions: new SessionPermissions(() => ({}), () => {}),
      modelEfforts: new ModelEffortPreferences({ file: '/tmp/dsh-remote-bridge-terminal-test/efforts.json' }),
      usage: new UsageService({ faces: () => ({}), now: Date.now, log: () => {} }),
      ownerPeer: createOwnerPeer(new Context()),
      now: Date.now,
      clientTimeZone: () => 'Asia/Shanghai',
      log: () => {},
    })
    cleanups.push(() => hub.dispose())
    const transportA = new RecordingTransport()
    const transportB = new RecordingTransport()
    const connA = hub.attach(transportA, { deviceId: 'dev_a' })
    const connB = hub.attach(transportB, { deviceId: 'dev_b' })
    await connA.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_TERMINAL] }))
    await connB.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_TERMINAL] }))
    transportA.sent.length = 0
    transportB.sent.length = 0

    await connA.handleText(requestFrame(2, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 'only-a' }))
    const att = sim.attachments[0]
    sim.emitSnapshot(att, 'secret for A')
    await connA.handleText(requestFrame(3, METHOD_TERMINAL_INPUT, { id: 'only-a', data: 'echo a' }))
    att.downlink.push({ type: 'output', sequence: 99, data: 'live output A' })
    await settle(30)

    const framesA = transportA.ofType('ev').filter(f => f.m === TOPIC_TERMINAL_FRAME)
    expect(framesA.length).toBeGreaterThan(0)
    expect(transportB.ofType('ev').filter(f => f.m === TOPIC_TERMINAL_FRAME)).toEqual([])
  })
})

describe('terminal.v1 backpressure, rate limiting, limits and cleanup', () => {
  it('operator enforces bounded uplink backpressure without killing the stream and keeps host sequence gapless after refusals', async () => {
    // Given the host and client fixtures for: enforces bounded uplink backpressure without killing the stream and keeps host sequence gapless after refusals
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    const sim = new HostTerminalsSim(gateway)
    sim.manualUplink = true
    await client.rpc(10, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't-bp' })
    const att = sim.attachments[0]
    const uplinkIter = (att.call.uplink as AsyncIterable<unknown>)[Symbol.asyncIterator]()

    const chunk = 'x'.repeat(32 * 1024)
    let reqId = 20
    let overflowRefused = false
    let acceptedCount = 0
    for (; acceptedCount < 64; acceptedCount += 1) {
      const ans = await client.rpc(reqId++, METHOD_TERMINAL_INPUT, { id: 't-bp', data: chunk, sequence: acceptedCount + 1 })
      if (!ans.ok) {
        expect(ans.e?.code).toBe(CODE_TERMINAL_INPUT_OVERFLOW)
        overflowRefused = true
        break
      }
    }
    expect(overflowRefused).toBe(true)
    expect(acceptedCount).toBeGreaterThan(0)
    expect(acceptedCount).toBeLessThan(64)
    expect(att.downlink.ended).toBe(false)
    expect(sim.processesKilled).toEqual([])

    const drainedSeqs: number[] = []
    for (let i = 0; i < 3; i += 1) {
      const step = await uplinkIter.next()
      expect(step.done).toBe(false)
      drainedSeqs.push((step.value as { sequence: number }).sequence)
    }
    expect(drainedSeqs).toEqual([1, 2, 3])

    const afterDrain = await client.rpc(reqId++, METHOD_TERMINAL_INPUT, { id: 't-bp', data: 'after-drain', sequence: acceptedCount + 1 })
    expect(afterDrain.ok).toBe(true)
    expect(afterDrain.r).toMatchObject({ sequence: acceptedCount + 1 })

    const allSeqs = [...drainedSeqs]
    for (let pulled = 3; pulled < acceptedCount + 1; pulled += 1) {
      const step = await uplinkIter.next()
      expect(step.done).toBe(false)
      allSeqs.push((step.value as { sequence: number }).sequence)
    }
    expect(allSeqs).toEqual(Array.from({ length: acceptedCount + 1 }, (_, i) => i + 1))
  })

  it('operator uses host environment limits (UTF-8 bytes, maxCols/maxRows) to refuse bad input without breaking the attachment', async () => {

    // Given the host and client fixtures for: uses host environment limits (UTF-8 bytes, maxCols/maxRows) to refuse bad input without breaking the attachment

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    const sim = new HostTerminalsSim(gateway)
    sim.environmentLimits = { ...sim.environmentLimits, maxInputBytes: 32, maxCols: 100, maxRows: 40 }
    await client.rpc(10, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't-lim' })
    const att = sim.attachments[0]

    const tooBig = '汉'.repeat(11)
    expect(tooBig.length).toBe(11)
    const r1 = await client.rpc(11, METHOD_TERMINAL_INPUT, { id: 't-lim', data: tooBig })
    expect(r1.e?.code).toBe('invalid-args')
    expect(r1.e?.msg).not.toContain(tooBig)

    expect((await client.rpc(12, METHOD_TERMINAL_INPUT, { id: 't-lim', type: 'resize', cols: 101, rows: 40 })).e?.code).toBe('invalid-args')
    expect((await client.rpc(13, METHOD_TERMINAL_INPUT, { id: 't-lim', type: 'resize', cols: 80, rows: 0 })).e?.code).toBe('invalid-args')
    expect(att.received).toEqual([])
    expect(att.downlink.ended).toBe(false)

    expect((await client.rpc(14, METHOD_TERMINAL_INPUT, { id: 't-lim', data: '汉'.repeat(10) })).ok).toBe(true)
    expect((await client.rpc(15, METHOD_TERMINAL_INPUT, { id: 't-lim', type: 'resize', cols: 100, rows: 40 })).ok).toBe(true)
    await settle(20)
    expect(att.received).toHaveLength(2)
    expect(att.sequenceError).toBeUndefined()
  })

  it('operator rate limits terminal.input per connection and refills over time without affecting other connections', async () => {

    // Given the host and client fixtures for: rate limits terminal.input per connection and refills over time without affecting other connections

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    let clock = 1_000_000
    const gatewayA = new FakeGateway()
    const gatewayB = new FakeGateway()
    const h1 = await openClient(gatewayA, { now: () => clock })
    const h2 = await openClient(gatewayB, { now: () => clock })
    const simA = new HostTerminalsSim(gatewayA)
    const simB = new HostTerminalsSim(gatewayB)
    await h1.rpc(10, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't1' })
    await h2.rpc(10, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't1' })

    for (let i = 0; i < TERMINAL_INPUT_COMMAND_BURST; i += 1) {
      expect((await h1.rpc(100 + i, METHOD_TERMINAL_INPUT, { id: 't1', data: 'a' })).ok).toBe(true)
    }
    const refused = await h1.rpc(999, METHOD_TERMINAL_INPUT, { id: 't1', data: 'sensitive-flood-secret' })
    expect(refused.e?.code).toBe('rate-limited')
    expect(h1.logs.join('\n')).not.toContain('sensitive-flood-secret')

    expect((await h2.rpc(1000, METHOD_TERMINAL_INPUT, { id: 't1', data: 'ok-from-other' })).ok).toBe(true)
    clock += 1000
    expect((await h1.rpc(1001, METHOD_TERMINAL_INPUT, { id: 't1', data: 'refilled' })).ok).toBe(true)
    await settle(30)

    expect(simA.attachments[0].received).toHaveLength(TERMINAL_INPUT_COMMAND_BURST + 1)
    expect(simA.attachments[0].received.some(r => r.data === 'sensitive-flood-secret')).toBe(false)
    expect(simB.attachments[0].received).toEqual([{ type: 'write', sequence: 1, data: 'ok-from-other' }])
  })

  it('operator bounds concurrent attachments per connection', async () => {

    // Given the host and client fixtures for: bounds concurrent attachments per connection

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    const sim = new HostTerminalsSim(gateway)
    for (let i = 0; i < TERMINAL_MAX_ATTACHMENTS; i += 1) {
      expect((await client.rpc(50 + i, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't-' + String(i) })).ok).toBe(true)
    }
    const overflow = await client.rpc(200, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't-overflow' })
    expect(overflow.e?.code).toBe(CODE_TERMINAL_ATTACHMENT_LIMIT)
    expect(sim.attachments).toHaveLength(TERMINAL_MAX_ATTACHMENTS)
  })
})

describe('terminal.v1 detach, close, disconnect, reconnect, pseudo sessions and idempotency', () => {
  it('operator detaches idempotently, drops unread queued input without replay and never kills the process', async () => {
    // Given the host and client fixtures for: detaches idempotently, drops unread queued input without replay and never kills the process
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    const sim = new HostTerminalsSim(gateway)
    sim.manualUplink = true
    await client.rpc(10, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't1' })
    const att = sim.attachments[0]
    expect((await client.rpc(11, METHOD_TERMINAL_INPUT, { id: 't1', data: 'queued-unread-1' })).ok).toBe(true)
    expect((await client.rpc(12, METHOD_TERMINAL_INPUT, { id: 't1', data: 'queued-unread-2' })).ok).toBe(true)

    const detached = await client.rpc(13, METHOD_TERMINAL_DETACH, { id: 't1' })
    expect(detached).toEqual({ ok: true, r: { ok: true, detached: true } })
    await settle(30)

    expect(att.call.signal?.aborted).toBe(true)
    expect(att.returnCount).toBeGreaterThan(0)
    expect(att.received).toEqual([])
    expect(sim.closedIds).toEqual([])
    expect(sim.processesKilled).toEqual([])

    const leftover = await att.call.uplink![Symbol.asyncIterator]().next()
    expect(leftover.done).toBe(true)

    const again = await client.rpc(14, METHOD_TERMINAL_DETACH, { id: 't1' })
    expect(again).toEqual({ ok: true, r: { ok: true, detached: false } })
    const afterInput = await client.rpc(15, METHOD_TERMINAL_INPUT, { id: 't1', data: 'nope' })
    expect(afterInput.e?.code).toBe(CODE_TERMINAL_NOT_ATTACHED)
  })

  it('operator protects against scope-mismatched detach and close terminates only the target terminal idempotently', async () => {

    // Given the host and client fixtures for: protects against scope-mismatched detach and close terminates only the target terminal idempotently

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    const sim = new HostTerminalsSim(gateway)
    await client.rpc(10, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 'shared-id' })

    const wrongScope = await client.rpc(11, METHOD_TERMINAL_DETACH, { id: 'shared-id', sessionId: 's2' })
    expect(wrongScope).toEqual({ ok: true, r: { ok: true, detached: false } })
    expect(sim.attachments[0].call.signal?.aborted).toBe(false)

    const closed = await client.rpc(12, METHOD_TERMINAL_CLOSE, { sessionId: 's1', id: 'shared-id' })
    expect(closed).toEqual({ ok: true, r: { ok: true, closed: true, id: 'shared-id' } })
    expect(gateway.lastArgs('terminal', 'close')).toEqual({ agentId: 's1', id: 'shared-id' })
    expect(sim.closedIds).toEqual(['shared-id'])
    expect(sim.processesKilled).toEqual(['shared-id'])
    expect((await client.rpc(13, METHOD_TERMINAL_INPUT, { id: 'shared-id', data: 'after close' })).e?.code).toBe(CODE_TERMINAL_NOT_ATTACHED)

    const closedAgain = await client.rpc(14, METHOD_TERMINAL_CLOSE, { sessionId: 's1', id: 'shared-id' })
    expect(closedAgain.ok).toBe(true)
    expect(sim.closedIds).toEqual(['shared-id', 'shared-id'])
  })

  it('operator socket disconnect detaches all attachments without killing host shells', async () => {

    // Given the host and client fixtures for: socket disconnect detaches all attachments without killing host shells

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    const sim = new HostTerminalsSim(gateway)
    await client.rpc(10, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't-a' })
    await client.rpc(11, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't-b' })
    expect((await client.rpc(12, METHOD_TERMINAL_INPUT, { id: 't-a', data: 'pwd' })).ok).toBe(true)
    await settle(20)

    client.connection.dispose()
    await settle(40)

    expect(sim.attachments).toHaveLength(2)
    for (const att of sim.attachments) {
      expect(att.call.signal?.aborted).toBe(true)
      expect(att.uplinkDone).toBe(true)
      expect(att.returnCount).toBeGreaterThan(0)
    }
    expect(sim.processesKilled).toEqual([])
    expect(sim.closedIds).toEqual([])
    expect(client.transport.closed?.code).toBe(1001)
  })

  it('operator re-attach on one connection replaces the old stream, never replays unread input, and ignores late old frames', async () => {

    // Given the host and client fixtures for: re-attach on one connection replaces the old stream, never replays unread input, and ignores late old frames

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    let stubbornResolve: ((result: IteratorResult<unknown>) => void) | undefined
    const streams: Array<{ call: import('./support/harness.ts').RecordedCall; downlink: ControllableStream }> = []
    gateway.follow = (call) => {
      const downlink = new ControllableStream()
      downlink.attach(call.signal)
      const index = streams.length
      streams.push({ call, downlink })
      if (index === 0) {
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise<IteratorResult<unknown>>(resolve => { stubbornResolve = resolve }),
            return: () => Promise.resolve({ done: true as const, value: undefined }),
          }),
        }
      }
      return downlink.iterable()
    }
    gateway.handler = async (call) => {
      if (call.namespace === 'session' && call.method === 'list') return { items: [{ sessionId: 's1' }] }
      if (call.namespace === 'terminal' && call.method === 'environment') return { maxInputBytes: 65536, maxCols: 500, maxRows: 200 }
      return {}
    }

    await client.rpc(10, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't1' })
    await client.rpc(11, METHOD_TERMINAL_INPUT, { id: 't1', data: 'stale-1' })
    await client.rpc(12, METHOD_TERMINAL_INPUT, { id: 't1', data: 'stale-2' })

    await client.rpc(13, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't1' })
    expect(streams).toHaveLength(2)
    expect(streams[0].call.signal?.aborted).toBe(true)

    stubbornResolve?.({ done: false, value: { type: 'output', sequence: 77, data: 'late-frame-from-old-stream' } })
    await settle(20)

    streams[1].downlink.push({ type: 'output', sequence: 1, data: 'fresh-stream-output' })
    await client.rpc(14, METHOD_TERMINAL_INPUT, { id: 't1', data: 'fresh-input' })

    const uplink2 = streams[1].call.uplink![Symbol.asyncIterator]()
    const firstInput = await uplink2.next()
    expect(firstInput.value).toEqual({ type: 'write', sequence: 1, data: 'fresh-input' })
    await settle(20)

    const payloads = client.frames().map(f => f.data)
    expect(payloads).not.toContain('late-frame-from-old-stream')
    expect(payloads).toContain('fresh-stream-output')
  })

  it('operator reconnects on a new connection with fresh snapshot and fresh sequence space without replaying old input', async () => {

    // Given the host and client fixtures for: reconnects on a new connection with fresh snapshot and fresh sequence space without replaying old input

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const sim = new HostTerminalsSim(gateway)
    const c1 = await openClient(gateway)
    await c1.rpc(10, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't1' })
    await c1.rpc(11, METHOD_TERMINAL_INPUT, { id: 't1', data: 'cmd-from-before-reconnect', sequence: 1 })
    await settle(20)
    expect(sim.attachments[0].received).toHaveLength(1)

    c1.connection.dispose()
    await settle(40)
    expect(sim.closedIds).toEqual([])
    expect(sim.processesKilled).toEqual([])
    const oldAtt = sim.attachments[0]
    const oldReceivedCount = oldAtt.received.length

    const c2 = await openClient(gateway)
    await c2.rpc(10, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't1' })
    expect(sim.attachments).toHaveLength(2)
    const newAtt = sim.attachments[1]
    sim.emitSnapshot(newAtt, '$ cmd-from-before-reconnect\nreconnected screen')
    await settle(20)

    expect(c2.frames('snapshot')[0]).toMatchObject({ id: 't1', screen: '$ cmd-from-before-reconnect\nreconnected screen' })
    const sent = await c2.rpc(11, METHOD_TERMINAL_INPUT, { id: 't1', data: 'after-reconnect', sequence: 1 })
    expect(sent).toEqual({ ok: true, r: { ok: true, sequence: 1, clientSequence: 1 } })
    await settle(20)

    expect(oldAtt.received).toHaveLength(oldReceivedCount)
    expect(newAtt.received).toEqual([{ type: 'write', sequence: 1, data: 'after-reconnect' }])
    expect(newAtt.sequenceError).toBeUndefined()
    // c2 never receives frames belonging to old attachments.
    expect(c2.frames().some(f => f.sequence === 77)).toBe(false)
  })

  it('operator handles pseudo/offline sessions in list without agent activation and cleans up failed pseudo-session attach', async () => {

    // Given the host and client fixtures for: handles pseudo/offline sessions in list without agent activation and cleans up failed pseudo-session attach

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    const pseudoId = 'pseudo-offline-session-not-live'
    const sim = new HostTerminalsSim(gateway)
    sim.roster[pseudoId] = [infoFor('t-offline', { state: 'exited', exitCode: 0 })]

    const listed = await client.rpc(10, METHOD_TERMINAL_LIST, { sessionId: pseudoId })
    expect(listed.ok).toBe(true)
    expect(listed.r).toEqual([infoFor('t-offline', { state: 'exited', exitCode: 0 })])
    expect(gateway.lastArgs('terminal', 'list')).toEqual({ sessionId: pseudoId })
    expect(gateway.countOf('terminal', 'environment')).toBe(0)

    // Pseudo session with no resolvable Agent lookup fails cleanly through host error code and leaks no attachment state.
    const origStream = gateway.stream.bind(gateway)
    gateway.stream = async (req: import('../src/core/wire.ts').GatewayInvokeRequest) => {
      if ((req.args as { agentId?: string }).agentId === pseudoId) {
        throw Object.assign(new Error('lookup agent failed for ' + pseudoId), { code: 'gateway/lookup-not-found' })
      }
      return await origStream(req)
    }
    const failedAttach = await client.rpc(11, METHOD_TERMINAL_ATTACH, { sessionId: pseudoId, id: 't-offline' })
    expect(failedAttach.ok).toBe(false)
    expect(failedAttach.e?.code).toBe('gateway/lookup-not-found')
    expect((await client.rpc(12, METHOD_TERMINAL_INPUT, { id: 't-offline', data: 'x' })).e?.code).toBe(CODE_TERMINAL_NOT_ATTACHED)
    expect(sim.processesKilled).toEqual([])

    // Same terminal id can be attached later on a real session without residue.
    const realAttach = await client.rpc(13, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't-offline' })
    expect(realAttach.ok).toBe(true)
  })

  it('operator terminates stream naturally when host downlink ends and emits one terminal end frame', async () => {

    // Given the host and client fixtures for: terminates stream naturally when host downlink ends and emits one terminal end frame

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const gateway = new FakeGateway()
    const client = await openClient(gateway)
    const sim = new HostTerminalsSim(gateway)
    await client.rpc(10, METHOD_TERMINAL_ATTACH, { sessionId: 's1', id: 't-end' })
    const att = sim.attachments[0]
    att.downlink.end()
    await settle(40)

    const ends = client.frames('end')
    expect(ends).toHaveLength(1)
    expect(ends[0]).toMatchObject({ id: 't-end', sessionId: 's1', type: 'end', reason: 'ended' })
    expect(att.uplinkDone).toBe(true)
    expect(sim.processesKilled).toEqual([])
  })
})
