import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { handleForkSide, startHostTurnServer } from '../src/remote-projects/host-turn-server.ts'
import type { HostTurnResponse } from '../src/remote-projects/host-turn-protocol.ts'

const tempDirs: string[] = []
const closers: Array<() => void> = []

afterEach(() => {
  for (const close of closers.splice(0)) close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function requestLines(socketPath: string, request: unknown, onResponse?: (response: HostTurnResponse) => void): Promise<HostTurnResponse[]> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(socketPath)
    let buffer = ''
    const responses: HostTurnResponse[] = []
    conn.setEncoding('utf8')
    conn.on('connect', () => { conn.write(`${JSON.stringify(request)}\n`) })
    conn.on('data', (chunk: string) => {
      buffer += chunk
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line !== '') {
          const response = JSON.parse(line) as HostTurnResponse
          responses.push(response)
          onResponse?.(response)
        }
        nl = buffer.indexOf('\n')
      }
    })
    conn.on('end', () => resolve(responses))
    conn.on('close', () => resolve(responses))
    conn.on('error', reject)
  })
}

function createFakeHost(options: { running?: boolean; manual?: boolean } = {}) {
  type Listener = (...args: unknown[]) => void
  const listeners = new Map<string, Set<Listener>>()
  const prompts: Array<Record<string, unknown>> = []
  const permissions: Array<{ session: unknown; preset: string }> = []
  const cancelled: string[] = []
  const forks: Array<{ sessionId: string; origin: string }> = []
  const created: Array<Record<string, unknown>> = []
  const subagentPrompts: Array<Record<string, unknown>> = []
  const subagentInterrupts: string[] = []
  const emitted: Array<Record<string, unknown>> = []
  const emit = (event: Record<string, unknown>): void => {
    emitted.push(event)
    for (const listener of listeners.get('session/event') ?? []) {
      listener({ id: 'session-host-1' }, event)
    }
  }
  const session = { id: 'session-host-1' }
  const finishTurn = (): void => {
    emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Hello ' }] } } })
    emit({ type: 'tool/call', data: { callId: 'call-1', name: 'bash', arguments: '{"command":"ls"}' } })
    emit({
      type: 'tool/result',
      data: { message: { toolCallId: 'call-1', content: [{ type: 'text', text: 'a.txt' }], isError: false } },
    })
    emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  }
  const controller = {
    async create(request: Record<string, unknown> = {}) {
      created.push(request)
      return { sessionId: typeof request.sessionId === 'string' ? request.sessionId : 'session-host-1' }
    },
    async resolveAgent() { return { agent: { session } } },
    async state() { return { running: options.running === true } },
    async prompt(request: Record<string, unknown>) {
      prompts.push(request)
      if (options.running !== true && options.manual !== true) {
        queueMicrotask(finishTurn)
      }
      return { accepted: true }
    },
    cancel(request: { sessionId: string }) {
      cancelled.push(request.sessionId)
      return { accepted: true }
    },
    async fork(request: { sessionId: string; origin: string }) {
      forks.push(request)
      return { sessionId: 'session-side-1' }
    },
  }
  const ctx = {
    get(name: string) {
      if (name === 'sessionController') return controller
      if (name === 'permissionPresets') {
        return { set(target: unknown, preset: string) { permissions.push({ session: target, preset }) } }
      }
      if (name === 'sessions') return { get: () => session }
      if (name === 'agentPresets') {
        return {
          remoteExportList: async () => ({
            presets: [
              { id: 'standard', name: 'Standard', order: 1, isDefault: true },
              { id: 'liangshen', name: '梁神模式', isDefault: false },
            ],
          }),
        }
      }
      if (name === 'subagents') {
        return {
          async prompt(request: Record<string, unknown>) {
            subagentPrompts.push(request)
            return { messageId: 'msg-1' }
          },
          async interruptByUser(childSessionId: string) {
            subagentInterrupts.push(childSessionId)
            return { accepted: true }
          },
        }
      }
      return undefined
    },
    on(event: string, listener: Listener) {
      const set = listeners.get(event) ?? new Set<Listener>()
      set.add(listener)
      listeners.set(event, set)
      return () => { set.delete(listener) }
    },
  }
  return { ctx, prompts, permissions, cancelled, forks, created, subagentPrompts, subagentInterrupts, emitted, finishTurn }
}

describe.skipIf(process.platform === 'win32')('host turn socket server', () => {
  it('operator streaming a prompt through the owning DSH host gets official events and done frames', async () => {
    // Given a fake DSH host exposing SessionController and permission presets
    const socketPath = join(makeTempDir('dsh-host-turn-'), 'dsh-ssh-host-turn.sock')
    const host = createFakeHost()
    const server = startHostTurnServer(host.ctx, { socketPath })
    if (server === undefined) throw new Error('host turn server did not start')
    closers.push(() => { server.close() })
    await server.ready

    // When a prompt request with an image streams through the socket
    const responses = await requestLines(socketPath, {
      op: 'prompt',
      requestId: 'req-host-1',
      sessionId: 'session-host-1',
      cwd: '/srv/app',
      prompt: 'run check',
      images: [{ mediaType: 'image/png', data: 'AA==', name: 'shot.png' }],
      mode: 'queue',
      stream: true,
      permissionMode: 'workspace-write',
    })

    // Then the host creates/serves the turn in-process and returns the live event sequence
    expect(statSync(socketPath).isSocket()).toBe(true)
    expect(responses[0]).toEqual({ type: 'accepted', sessionId: 'session-host-1', started: true })
    expect(responses).toContainEqual({
      type: 'event',
      event: { kind: 'delta', text: 'Hello ' },
    })
    expect(responses).toContainEqual({
      type: 'event',
      event: { kind: 'tool_start', callId: 'call-1', name: 'bash', arguments: '{"command":"ls"}' },
    })
    expect(responses).toContainEqual({
      type: 'event',
      event: { kind: 'tool_end', callId: 'call-1', name: '', output: 'a.txt', isError: false },
    })
    expect(responses.at(-1)).toEqual({ type: 'done', ok: true })
    expect(host.prompts).toHaveLength(1)
    expect(host.prompts[0]).toMatchObject({
      requestId: 'req-host-1',
      sessionId: 'session-host-1',
      mode: 'queue',
      content: [
        { type: 'text', text: 'run check' },
        { type: 'image', mediaType: 'image/png', data: 'AA==', name: 'shot.png' },
      ],
    })
    expect(host.permissions).toEqual([{ session: { id: 'session-host-1' }, preset: 'workspace-write' }])
  })

  it('operator steering or cancelling a running host session uses the host controller instead of spawning a turn', async () => {
    // Given a running host session whose state reports running
    const socketPath = join(makeTempDir('dsh-host-turn-'), 'dsh-ssh-host-turn.sock')
    const host = createFakeHost({ running: true })
    const server = startHostTurnServer(host.ctx, { socketPath })
    if (server === undefined) throw new Error('host turn server did not start')
    closers.push(() => { server.close() })
    await server.ready

    // When a steer request arrives while running, then a cancel request
    const steer = await requestLines(socketPath, {
      op: 'prompt',
      requestId: 'req-host-2',
      sessionId: 'session-host-1',
      cwd: '/srv/app',
      prompt: 'change course',
      mode: 'steer',
      stream: false,
    })
    const cancel = await requestLines(socketPath, { op: 'cancel', sessionId: 'session-host-1' })

    // Then the steer is accepted without streaming a new turn and cancel reaches the controller
    expect(steer).toEqual([
      { type: 'accepted', sessionId: 'session-host-1', started: false },
      { type: 'done', ok: true },
    ])
    expect(host.prompts[0]).toMatchObject({ mode: 'steer' })
    expect(host.cancelled).toEqual(['session-host-1'])
    expect(cancel).toEqual([{ type: 'accepted-cancel' }])
  })

  it('operator querying cached running sessions receives authoritative per-session host states', async () => {
    // Given a live host whose historical session is no longer running
    const socketPath = join(makeTempDir('dsh-host-turn-states-'), 'dsh-ssh-host-turn.sock')
    const host = createFakeHost({ running: false })
    const server = startHostTurnServer(host.ctx, { socketPath })
    if (server === undefined) throw new Error('host turn server did not start')
    closers.push(() => { server.close() })
    await server.ready

    // When a remote index reconciliation asks for that session and a duplicate id
    const responses = await requestLines(socketPath, {
      op: 'session-states',
      sessionIds: ['session-host-1', 'session-host-1'],
    })

    // Then the host answers once per unique session without starting or cancelling work
    expect(responses).toEqual([{
      type: 'session-states',
      states: [{ sessionId: 'session-host-1', running: false }],
    }])
    expect(host.prompts).toHaveLength(0)
    expect(host.cancelled).toHaveLength(0)
  })

  it('operator opening a new session through the host bridge gets the created session id', async () => {
    // Given a fake host session that must be created for a draft prompt
    const dir = makeTempDir('dsh-host-turn-create-')
    const createSocket = join(dir, 'dsh-ssh-host-turn.sock')
    const host = createFakeHost({ running: true })
    const server = startHostTurnServer(host.ctx, { socketPath: createSocket })
    if (server === undefined) throw new Error('host turn server did not start')
    closers.push(() => { server.close() })
    await server.ready

    // When a new draft prompt is sent without a session id
    const responses = await requestLines(createSocket, {
      op: 'prompt',
      requestId: 'req-host-3',
      cwd: '/srv/app',
      prompt: 'start fresh',
      mode: 'queue',
      stream: false,
    })

    // Then the response reports the host-created session id
    expect(responses[0]).toEqual({ type: 'accepted', sessionId: 'session-host-1', started: false })
  })

  it('operator listing remote agent presets and starting a preset-bound session reaches the host registry', async () => {
    // Given a running host bridge whose agent preset registry exposes its roster
    const dir = makeTempDir('dsh-host-turn-presets-')
    const socketPath = join(dir, 'dsh-ssh-host-turn.sock')
    const host = createFakeHost({ running: true })
    const server = startHostTurnServer(host.ctx, { socketPath })
    if (server === undefined) throw new Error('host turn server did not start')
    closers.push(() => { server.close() })
    await server.ready

    // When the client lists presets and starts a new session naming one
    const listed = await requestLines(socketPath, { op: 'list-presets' })
    const started = await requestLines(socketPath, {
      op: 'prompt',
      requestId: 'req-host-preset',
      cwd: '/srv/app',
      prompt: 'start with remote preset',
      mode: 'queue',
      stream: false,
      agentPreset: 'liangshen',
    })

    // Then the full roster returns and the newly created session carries the chosen preset
    expect(listed[0]).toEqual({
      type: 'presets',
      presets: [
        { id: 'standard', name: 'Standard', order: 1, isDefault: true },
        { id: 'liangshen', name: '梁神模式' },
      ],
    })
    expect(started[0]).toEqual({ type: 'accepted', sessionId: 'session-host-1', started: false })
    expect(host.created[0]).toMatchObject({ cwd: '/srv/app', agentPreset: 'liangshen' })
  })

  it('operator starting a side conversation forks the remote session on the owning host', async () => {
    // Given a running host bridge with a fake session controller that can fork
    const dir = makeTempDir('dsh-host-turn-side-')
    const socketPath = join(dir, 'dsh-ssh-host-turn.sock')
    const host = createFakeHost({ running: true })
    const server = startHostTurnServer(host.ctx, { socketPath })
    if (server === undefined) throw new Error('host turn server did not start')
    closers.push(() => { server.close() })
    await server.ready

    // When the client asks the bridge to fork a side conversation
    const responses = await requestLines(socketPath, {
      op: 'fork-side',
      requestId: 'req-side-1',
      sessionId: 'session-host-1',
    })

    // Then the controller forks with side origin and returns the child session id
    expect(responses[0]).toEqual({ type: 'forked', sessionId: 'session-side-1' })
    expect(host.forks).toEqual([{ sessionId: 'session-host-1', origin: 'side' }])
  })

  it('operator streaming a prompt that stays silent through a long tool wait receives heartbeat frames until the turn ends', async () => {
    // Given a host bridge whose streamed turn stays silent until the test releases it
    const dir = makeTempDir('dsh-host-turn-heartbeat-')
    const socketPath = join(dir, 'dsh-ssh-host-turn.sock')
    const host = createFakeHost({ manual: true })
    const server = startHostTurnServer(host.ctx, { socketPath, heartbeatMs: 20 })
    if (server === undefined) throw new Error('host turn server did not start')
    closers.push(() => { server.close() })
    await server.ready
    let beat: (() => void) | undefined
    const heartbeatSeen = new Promise<void>((resolve) => { beat = resolve })

    // When the prompt streams through the socket while the turn produces no session events
    const pending = requestLines(socketPath, {
      op: 'prompt',
      requestId: 'req-hb-1',
      sessionId: 'session-host-1',
      cwd: '/srv/app',
      prompt: 'long tool wait',
      mode: 'queue',
      stream: true,
    }, (response) => { if (response.type === 'heartbeat') beat?.() })

    // Then heartbeat frames keep the stream alive while the silent turn is still running
    await heartbeatSeen
    host.finishTurn()
    const responses = await pending
    expect(responses.filter(response => response.type === 'heartbeat').length).toBeGreaterThanOrEqual(1)
    expect(responses.at(-1)).toEqual({ type: 'done', ok: true })
  })

  it('operator creating a fresh remote session gets host creation with the explicit id before the prompt runs', async () => {
    // Given a fake remote host with a custom session factory
    const dir = makeTempDir('dsh-host-turn-fresh-')
    const socketPath = join(dir, 'dsh-ssh-host-turn.sock')
    const host = createFakeHost({ manual: true })
    const server = startHostTurnServer(host.ctx, { socketPath })
    if (server === undefined) throw new Error('host turn server did not start')
    closers.push(() => { server.close() })
    await server.ready
    // When a fresh prompt arrives with a chosen session id
    const responses = await requestLines(socketPath, {
      op: 'prompt',
      requestId: 'req-fresh-1',
      sessionId: 'session-fresh-1',
      cwd: '/srv/app',
      prompt: 'hello fresh',
      mode: 'queue',
      stream: false,
      fresh: true,
    })
    // Then the host creates that exact id before the prompt is delivered
    expect(host.created).toContainEqual(expect.objectContaining({ sessionId: 'session-fresh-1', cwd: '/srv/app' }))
    expect(host.prompts[0]).toMatchObject({ requestId: 'req-fresh-1', sessionId: 'session-fresh-1' })
    expect(responses.some(response => response.type === 'accepted' && response.sessionId === 'session-fresh-1')).toBe(true)
  })

  it('operator continuing or stopping a remote subagent reaches the remote subagent service', async () => {
    // Given a fake remote host exposing its subagent service
    const dir = makeTempDir('dsh-host-turn-subagent-')
    const socketPath = join(dir, 'dsh-ssh-host-turn.sock')
    const host = createFakeHost({ manual: true })
    const server = startHostTurnServer(host.ctx, { socketPath })
    if (server === undefined) throw new Error('host turn server did not start')
    closers.push(() => { server.close() })
    await server.ready
    // When the operator continues and then interrupts the remote child
    const responses = await requestLines(socketPath, {
      op: 'subagent-prompt',
      requestId: 'req-child-1',
      childSessionId: 'child-1',
      delivery: 'steer',
      content: [{ type: 'text', text: 'keep going' }],
    })
    // Then both requests reach the remote subagent service with the caller identity
    expect(responses).toEqual([{ type: 'accepted-subagent', messageId: 'msg-1' }])
    expect(host.subagentPrompts[0]).toMatchObject({
      requestId: 'req-child-1',
      childSessionId: 'child-1',
      delivery: 'steer',
      content: [{ type: 'text', text: 'keep going' }],
    })
    const interrupted = await requestLines(socketPath, { op: 'subagent-interrupt', childSessionId: 'child-1' })
    expect(interrupted).toEqual([{ type: 'accepted-interrupt' }])
    expect(host.subagentInterrupts).toEqual(['child-1'])
  })

  it('operator creating or resetting a session on an environment-backed registry resolves workspaceId from environments', async () => {
    // Given a host whose workspaceRegistry resolves directories through defaultEnvironmentId
    const socketPath = join(makeTempDir('dsh-host-turn-env-'), 'dsh-ssh-host-turn.sock')
    const base = createFakeHost({ running: true })
    const envRegistry = {
      list: () => [{ id: 'ws-env-1', defaultEnvironmentId: 'env-1' }],
      environments: {
        mainDirectory: (id: string): string => (id === 'env-1' ? '/srv/env-app' : ''),
      },
    }
    const envCtx = {
      ...base.ctx,
      get(name: string) {
        if (name === 'workspaceRegistry') return envRegistry
        return base.ctx.get(name)
      },
    }
    const server = startHostTurnServer(envCtx, { socketPath })
    if (server === undefined) throw new Error('host turn server did not start')
    closers.push(() => { server.close() })
    await server.ready

    // When both a fresh session and a new draft session request that cwd
    const fresh = await requestLines(socketPath, {
      op: 'prompt',
      requestId: 'req-env-fresh',
      sessionId: 'session-env-fresh',
      fresh: true,
      cwd: '/srv/env-app',
      prompt: 'hi fresh',
      mode: 'queue',
      stream: false,
    })
    const created = await requestLines(socketPath, {
      op: 'prompt',
      requestId: 'req-env-new',
      cwd: '/srv/env-app',
      prompt: 'hi new',
      mode: 'queue',
      stream: false,
    })

    // Then both controller.create calls carry the matched workspaceId
    expect(fresh[0]).toMatchObject({ type: 'accepted', sessionId: 'session-env-fresh' })
    expect(created[0]).toMatchObject({ type: 'accepted', sessionId: 'session-host-1' })
    expect(base.created).toEqual([
      { sessionId: 'session-env-fresh', workspaceId: 'ws-env-1' },
      { workspaceId: 'ws-env-1' },
    ])
  })

})

describe('host turn socket server platform support', () => {
  it.runIf(process.platform === 'win32')('operator requesting a host-turn bridge on Windows gets no server handle', () => {
    // Given a Windows host and an otherwise valid socket location
    const socketPath = join(makeTempDir('dsh-host-turn-win32-'), 'dsh-ssh-host-turn.sock')

    // When the host-turn bridge startup is requested
    const server = startHostTurnServer({}, { socketPath })

    // Then the bridge declines to start because Windows does not support the Unix socket transport
    expect(server).toBeUndefined()
  })
})

interface TestForkPlan {
  cut: { kind: string }
  meta: { origin: string; parentSession: string }
  beforePresetMount: (agentCtx: unknown, agent: unknown) => void
  afterPresetMount: (agentCtx: unknown, agent: unknown) => Promise<void>
}

function recordingSocket() {
  const lines: Array<Record<string, unknown>> = []
  let ended = false
  const socket = {
    destroyed: false,
    writable: true,
    write(chunk: string) {
      lines.push(JSON.parse(chunk.trim()) as Record<string, unknown>)
      return true
    },
    end() {
      ended = true
    },
  } as unknown as Socket
  return { socket, lines, isEnded: () => ended }
}

function sideBridgeScenario(options: {
  sourceOrigin?: string
  projectionValues?: Record<string, unknown>
  inherited?: Array<{ type: string; data?: unknown }>
  inheritedEventCount?: number
  childSessionId?: string
} = {}) {
  const inboxItems = ['inherited queued prompt']
  const appended: Array<{ type: string; data: unknown }> = []
  const readRanges: Array<[number | undefined, number | undefined]> = []
  const projectionKeys: Array<readonly string[]> = []
  const planShapes: Array<{ cut: { kind: string }; meta: { origin: string; parentSession: string } }> = []
  const forkSessionIds: string[] = []
  const legacyForkCalls: Array<Record<string, unknown>> = []
  const hookOrder: string[] = []
  const inherited = options.inherited ?? []
  const inheritedEventCount = options.inheritedEventCount ?? inherited.length
  const childAgent = {
    inbox: { items: inboxItems, clear() { inboxItems.length = 0 } },
    session: {
      inheritedEventCount,
      async readEvents(from = 0, to = inherited.length) {
        readRanges.push([from, to])
        return inherited.slice(from, to)
      },
      append(type: string, data: unknown) { appended.push({ type, data }) },
    },
  }
  const projections = {
    getProjections(_session: unknown, keys: readonly string[]) {
      projectionKeys.push(keys)
      return { values: options.projectionValues ?? {} }
    },
  }
  const agentCtx = { get: (name: string) => (name === 'sessionProjections' ? projections : undefined) }
  const controller = {
    async fork(request: Record<string, unknown>) {
      legacyForkCalls.push(request)
      return { sessionId: 'legacy-side' }
    },
    async forkSession(sessionId: string, plan: (source: unknown) => TestForkPlan | Promise<TestForkPlan>) {
      forkSessionIds.push(sessionId)
      const chosen = await plan({ header: { origin: options.sourceOrigin ?? 'user', id: sessionId } })
      planShapes.push({ cut: chosen.cut, meta: chosen.meta })
      hookOrder.push('before')
      chosen.beforePresetMount(agentCtx, childAgent)
      hookOrder.push('after')
      await chosen.afterPresetMount(agentCtx, childAgent)
      return { sessionId: options.childSessionId ?? 'session-side-new' }
    },
  }
  const ctx = { get: (name: string) => (name === 'sessionController' ? controller : undefined) }
  return { ctx, inboxItems, appended, readRanges, projectionKeys, planShapes, forkSessionIds, legacyForkCalls, hookOrder }
}

describe('host turn side fork bridge', () => {
  it('operator forking a side conversation on a legacy host falls back to controller fork with side origin', async () => {
    // Given a controller that exposes only fork and no forkSession
    const forkCalls: Array<Record<string, unknown>> = []
    const ctx = {
      get(name: string) {
        if (name !== 'sessionController') return undefined
        return {
          async fork(request: Record<string, unknown>) {
            forkCalls.push(request)
            return { sessionId: 'session-side-legacy' }
          },
        }
      },
    }
    const out = recordingSocket()

    // When fork-side is handled on that controller
    await handleForkSide(ctx, out.socket, 'session-host-1')

    // Then the legacy side fork runs and the bridge answers with its child id and closes the socket
    expect(forkCalls).toEqual([{ sessionId: 'session-host-1', origin: 'side' }])
    expect(out.lines).toEqual([{ type: 'forked', sessionId: 'session-side-legacy' }])
    expect(out.isEnded()).toBe(true)
  })

  it('operator forking a side conversation on forkSession host cuts at latest-started and clears inherited inbox, todo, plan and goal', async () => {
    // Given a forkSession controller whose source has an unfinished inherited todo, active plan and live goal
    const scenario = sideBridgeScenario({
      inheritedEventCount: 4,
      inherited: [
        { type: 'todo/write', data: { todos: [{ id: 't1', status: 'completed' }] } },
        { type: 'todo/write', data: { todos: [{ id: 't1', status: 'pending' }] } },
        { type: 'user/message', data: { text: 'work' } },
        { type: 'turn/start', data: {} },
        { type: 'todo/write', data: { todos: [] } },
      ],
      projectionValues: {
        todos: [],
        plan: { active: true, pending: false },
        goal: { goal: { id: 'goal-1', revision: 3 }, updatedAt: 9_999_999_999_000 },
      },
    })
    const out = recordingSocket()

    // When fork-side runs and the host invokes both preset mount hooks
    await handleForkSide(scenario.ctx, out.socket, 'session-host-1')

    // Then forkSession is used with the latest-started cut and side meta, beforePresetMount clears inbox first, and afterPresetMount resets todo, plan and goal
    expect(scenario.forkSessionIds).toEqual(['session-host-1'])
    expect(scenario.legacyForkCalls).toEqual([])
    expect(scenario.planShapes).toEqual([{ cut: { kind: 'latest-started' }, meta: { origin: 'side', parentSession: 'session-host-1' } }])
    expect(scenario.hookOrder).toEqual(['before', 'after'])
    expect(scenario.inboxItems).toEqual([])
    expect(scenario.readRanges).toEqual([[0, 4]])
    expect(scenario.projectionKeys).toEqual([['todos', 'plan', 'goal']])
    expect(scenario.appended).toEqual([
      { type: 'todo/write', data: { todos: [] } },
      { type: 'plan/mode', data: { active: false } },
      {
        type: 'goal/change',
        data: {
          kind: 'goal/change',
          version: 1,
          operation: 'clear',
          cleared: { id: 'goal-1', revision: 4 },
          clearedAt: 9_999_999_999_000,
        },
      },
    ])
    expect(out.lines).toEqual([{ type: 'forked', sessionId: 'session-side-new' }])
    expect(out.isEnded()).toBe(true)
  })

  it('operator forking a side conversation clears projected todos and pending plan without emitting goal clear when no goal is active', async () => {
    // Given a source whose todos projection still lists an item and whose plan is pending after the turn, with no goal
    const scenario = sideBridgeScenario({
      inherited: [{ type: 'todo/write', data: { todos: [{ id: 't1', status: 'completed' }] } }],
      projectionValues: {
        todos: [{ id: 't2', status: 'in_progress' }],
        plan: { active: false, pending: true },
        goal: null,
      },
    })
    const out = recordingSocket()

    // When fork-side runs its preset hooks
    await handleForkSide(scenario.ctx, out.socket, 'session-host-2')

    // Then only todo/write and plan/mode resets are appended and the forked session id returns
    expect(scenario.appended).toEqual([
      { type: 'todo/write', data: { todos: [] } },
      { type: 'plan/mode', data: { active: false } },
    ])
    expect(out.lines).toEqual([{ type: 'forked', sessionId: 'session-side-new' }])
  })

  it('operator forking a side conversation from an already clean source leaves todo, plan and goal records untouched', async () => {
    // Given a source whose todos are completed and whose plan and goal projections are inactive or null
    const scenario = sideBridgeScenario({
      inherited: [{ type: 'todo/write', data: { todos: [{ id: 't1', status: 'completed' }] } }],
      projectionValues: {
        todos: [],
        plan: { active: false, pending: false },
        goal: null,
      },
    })
    const out = recordingSocket()

    // When fork-side runs its preset hooks
    await handleForkSide(scenario.ctx, out.socket, 'session-host-3')

    // Then no state reset records are appended while the inherited inbox is still cancelled
    expect(scenario.appended).toEqual([])
    expect(scenario.inboxItems).toEqual([])
    expect(out.lines).toEqual([{ type: 'forked', sessionId: 'session-side-new' }])
  })

  it('operator forking a side conversation from a subagent or another side conversation gets a bad-request refusal', async () => {
    // Given forkSession sources whose header origin is subagent or side
    const origins = [
      { origin: 'subagent', error: 'a subagent Session cannot be the source of a side conversation' },
      { origin: 'side', error: 'a side conversation cannot be the source of another side conversation' },
    ]
    const linesByOrigin: Array<Array<Record<string, unknown>>> = []

    // When fork-side evaluates its plan against each refused source origin
    for (const entry of origins) {
      const scenario = sideBridgeScenario({ sourceOrigin: entry.origin })
      const out = recordingSocket()
      await handleForkSide(scenario.ctx, out.socket, 'session-host-4')
      linesByOrigin.push(out.lines)
    }

    // Then each is answered with gateway/bad-request instead of publishing a side child
    expect(linesByOrigin).toEqual(origins.map(entry => [{ type: 'error', error: entry.error, code: 'gateway/bad-request' }]))
  })

  it('operator forking a side conversation when the host controller has neither fork method gets an unavailable error', async () => {
    // Given a sessionController service exposing neither forkSession nor fork
    const ctx = { get: (name: string) => (name === 'sessionController' ? {} : undefined) }
    const out = recordingSocket()

    // When fork-side is requested
    await handleForkSide(ctx, out.socket, 'session-host-5')

    // Then the bridge reports the unavailable controller and closes the socket
    expect(out.lines).toEqual([{ type: 'error', error: 'remote host session controller unavailable' }])
    expect(out.isEnded()).toBe(true)
  })
})
