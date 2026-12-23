import { describe, expect, it, vi } from 'vitest'
import { AgentsError } from '../src/core/errors.ts'
import type { HarnessAdapter } from '../src/host/harness-adapter.ts'
import type {
  HarnessDriver,
  HarnessDriverContext,
  HarnessStdio,
  HarnessStdioExit,
  HarnessTurnOutcome,
} from '../src/host/harness-driver.ts'
import { HarnessSessionManager, type HarnessSessionManagerOptions } from '../src/host/harness-session.ts'
import type { HarnessSessionTransport } from '../src/host/harness-session-transport.ts'
import type { HarnessPermissionView, HarnessProfile, HarnessProtocolKind, HarnessToolView } from '../src/protocol.ts'
import { createPrng } from '../../../shared/testing/pbt.ts'

class FakeStdio implements HarnessStdio {
  written = ''
  closed = false
  private info: HarnessStdioExit | undefined
  private readonly dataListeners = new Set<(chunk: Buffer) => void>()
  private readonly stderrListeners = new Set<(chunk: Buffer) => void>()
  private readonly exitListeners = new Set<(info: HarnessStdioExit) => void>()

  write(data: string): void {
    if (this.info !== undefined) throw new Error('the fake stdio is closed')
    this.written += data
  }

  onData(listener: (chunk: Buffer) => void): () => void { this.dataListeners.add(listener); return () => { this.dataListeners.delete(listener) } }

  onStderr(listener: (chunk: Buffer) => void): () => void { this.stderrListeners.add(listener); return () => { this.stderrListeners.delete(listener) } }

  onExit(listener: (info: HarnessStdioExit) => void): () => void {
    if (this.info !== undefined) { listener(this.info); return () => undefined }
    this.exitListeners.add(listener)
    return () => { this.exitListeners.delete(listener) }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.exit({ code: 0 })
  }

  exit(info: HarnessStdioExit): void {
    if (this.info !== undefined) return
    this.info = info
    for (const listener of [...this.exitListeners]) listener(info)
  }

  get exited(): boolean { return this.info !== undefined }
  get exitCode(): number | null { return this.info?.code ?? null }
  get exitSignal(): string | null { return this.info?.signal ?? null }
}

class FakeDriver implements HarnessDriver {
  readonly kind: HarnessProtocolKind
  sessionId: string | undefined
  started = false
  closed = 0
  cancels = 0
  readonly prompts: string[] = []
  readonly permissions: Array<{ requestId: string; optionId: string }> = []
  private readonly ctx: HarnessDriverContext
  private pending: ((outcome: HarnessTurnOutcome) => void) | undefined
  private failStart: boolean

  constructor(ctx: HarnessDriverContext, kind: HarnessProtocolKind, failStart = false) {
    this.ctx = ctx
    this.kind = kind
    this.failStart = failStart
    ctx.stdio.onExit(() => {
      if (this.pending !== undefined) this.resolve({ ok: false, text: '', error: 'the harness process exited' })
    })
  }

  async start(): Promise<void> {
    if (this.failStart) throw new Error('handshake refused')
    this.started = true
    this.sessionId = 'native-session-1'
    this.ctx.events.onSessionId(this.sessionId)
  }

  prompt(text: string, signal?: AbortSignal): Promise<HarnessTurnOutcome> {
    this.prompts.push(text)
    return new Promise<HarnessTurnOutcome>((resolve) => {
      this.pending = resolve
      const onAbort = (): void => {
        this.cancels += 1
        this.resolve({ ok: false, text: '', aborted: true, error: 'the harness turn was cancelled' })
      }
      if (signal?.aborted === true) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  async cancel(): Promise<void> {
    if (this.pending === undefined) return
    this.cancels += 1
    this.resolve({ ok: false, text: '', aborted: true, error: 'the harness turn was cancelled' })
  }

  respondPermission(requestId: string, decision: { optionId: string }): void {
    this.permissions.push({ requestId, optionId: decision.optionId })
  }

  async close(): Promise<void> {
    this.closed += 1
  }

  resolve(outcome: HarnessTurnOutcome): void {
    const pending = this.pending
    this.pending = undefined
    pending?.(outcome)
  }

  delta(kind: 'assistant' | 'thought', text: string): void { this.ctx.events.onDelta(kind, text) }
  message(kind: 'assistant' | 'thought', text: string): void { if (kind === 'assistant') this.ctx.events.onAssistantMessage(text); else this.ctx.events.onThoughtMessage(text) }
  tool(tool: HarnessToolView): void { this.ctx.events.onToolUpdate(tool) }
  status(text: string): void { this.ctx.events.onStatus(text) }
  permission(view: HarnessPermissionView): void { this.ctx.events.onPermission(view) }
  cancelPermission(requestId: string): void { this.ctx.events.onPermissionCancelled?.(requestId) }
}

interface Fixture {
  manager: HarnessSessionManager
  adapter: HarnessAdapter
  profile: HarnessProfile
  stdios: FakeStdio[]
  drivers: FakeDriver[]
}

function makeFixture(options: Partial<HarnessSessionManagerOptions> & { profile?: Partial<HarnessProfile>; kind?: HarnessProtocolKind; failStart?: boolean } = {}): Fixture {
  const kind = options.kind ?? 'acp'
  const adapter: HarnessAdapter = {
    id: 'fake',
    label: 'Fake CLI',
    description: 'A fake protocol adapter',
    defaultCommand: 'fake',
    invocation: () => ({ argv: ['fake'] }),
    interpret: () => ({ ok: true, text: '' }),
    protocol: { kind, launch: profile => ({ argv: ['fake', ...(profile.args ?? [])] }) },
  }
  const profile: HarnessProfile = {
    id: 'fake',
    name: 'Fake CLI',
    adapter: 'fake',
    enabled: true,
    transport: 'local',
    permissions: 'auto',
    createdAt: 1,
    updatedAt: 1,
    ...options.profile,
  }
  const stdios: FakeStdio[] = []
  const drivers: FakeDriver[] = []
  const transport: HarnessSessionTransport = {
    async open() {
      const stdio = new FakeStdio()
      stdios.push(stdio)
      return { cwd: '/work', stdio }
    },
  }
  let tick = 1000
  const manager = new HarnessSessionManager({
    transport,
    driverFactory: (ctx) => {
      const driver = new FakeDriver(ctx, ctx.adapter.protocol?.kind ?? kind, options.failStart === true)
      drivers.push(driver)
      return driver
    },
    now: () => ++tick,
    idleTtlMs: 60_000,
    closedTtlMs: 60_000,
    ...options,
  })
  return { manager, adapter, profile, stdios, drivers }
}

async function codeOf(action: () => unknown): Promise<string> {
  try {
    await action()
  } catch (error) {
    if (error instanceof AgentsError) return error.code
    throw error
  }
  throw new Error('the operation did not refuse')
}

const allowViews: HarnessPermissionView = {
  requestId: 'perm-1',
  title: 'Run a shell command',
  summary: 'rm -rf build',
  options: [
    { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
  ],
}

describe('harness session manager lifecycle', () => {
  it('operator starting arbitrary session sequences keeps every slot until the public live cap is reached', async () => {
    // Given deterministic session caps and sequence lengths around the former admission-accounting boundary
    const rng = createPrng(0x51a7c0de)
    for (let sample = 0; sample < 40; sample += 1) {
      const maxSessions = rng.int(2, 16)
      const total = maxSessions + rng.int(1, 24)
      const fixture = makeFixture({ maxSessions })
      try {
        // When sequential public starts complete and evict through the manager without hitting the concurrent-start refusal
        for (let started = 1; started <= total; started += 1) {
          await fixture.manager.start(fixture.profile, fixture.adapter)
          // Then the public roster retains exactly the live cap rather than leaking phantom starting reservations
          expect(fixture.manager.live({})).toHaveLength(Math.min(started, maxSessions))
          expect(fixture.manager.live({}).filter(session => session.status !== 'closed' && session.status !== 'failed')).toHaveLength(Math.min(started, maxSessions))
        }
      } finally {
        fixture.manager.dispose()
      }
    }
  })

  it('operator polling serialized live views sees fresh exact output across arbitrary session event sequences', async () => {
    // Given two real sessions with deterministic interleaved deltas, messages, tools, statuses and filtered queries
    const fixture = makeFixture({ profile: { permissions: 'manual' } })
    const first = await fixture.manager.start(fixture.profile, fixture.adapter, { parentSessionId: 'root', callId: 'call-1' })
    const second = await fixture.manager.start({ ...fixture.profile, id: 'fake-2' }, fixture.adapter, { parentSessionId: 'root', runId: 'run-2' })
    const queries = [{}, { id: first.id }, { id: second.id }, { parentSessionId: 'root' }, { runId: 'run-2' }, { profileId: 'fake-2' }]
    const expectExactLiveJson = (): void => {
      for (const query of queries) expect(fixture.manager.liveJson(query)).toBe(JSON.stringify({ sessions: fixture.manager.live(query) }))
    }
    const rng = createPrng(0x51e11e)
    try {
      // When protocol events mutate both stable and previously cached transcript entries
      for (let step = 0; step < 160; step += 1) {
        const driver = fixture.drivers[rng.int(0, 1)]!
        if (rng.bool(0.35)) driver.delta('assistant', 'delta-' + String(step))
        else if (rng.bool(0.25)) driver.message('assistant', 'message-' + String(step))
        else if (rng.bool(0.5)) driver.tool({ id: 'tool-' + String(step % 7), title: 'Tool ' + String(step), status: step % 2 === 0 ? 'in_progress' : 'completed' })
        else driver.status('status-' + String(step))
        // Then every cached or rebuilt serialized response exactly equals the unchanged public live projection
        expectExactLiveJson()
      }
      await fixture.manager.close(first.id)
      expectExactLiveJson()
      const cached = fixture.manager.liveJson({})
      const external = fixture.manager.live({})
      expect(external[0]?.transcript.length).toBeGreaterThan(0)
      external[0]!.transcript[0]!.text = 'external mutation must not enter the cache'
      expect(fixture.manager.liveJson({})).toBe(cached)
    } finally {
      fixture.manager.dispose()
    }
  })

  it('operator session admission matches an exhaustive bounded start-close reference model', async () => {
    // Given every four-operation sequence over start, close-oldest and close-newest at capacities two and three
    let checked = 0
    for (const maxSessions of [2, 3]) {
      for (let code = 0; code < 3 ** 4; code += 1) {
        const fixture = makeFixture({ maxSessions })
        let expectedActive = 0
        let digits = code
        try {
          // When the real public manager executes one complete bounded operation sequence
          for (let index = 0; index < 4; index += 1) {
            const operation = digits % 3
            digits = Math.floor(digits / 3)
            if (operation === 0) {
              await fixture.manager.start(fixture.profile, fixture.adapter)
              if (expectedActive === maxSessions) expectedActive -= 1
              expectedActive += 1
            } else {
              const active = fixture.manager.live({})
                .filter(session => session.status !== 'closed' && session.status !== 'failed')
                .sort((left, right) => left.updatedAt - right.updatedAt)
              const target = operation === 1 ? active[0] : active.at(-1)
              if (target !== undefined) {
                await fixture.manager.close(target.id)
                expectedActive -= 1
              }
            }
            const actual = fixture.manager.live({}).filter(session => session.status !== 'closed' && session.status !== 'failed')
            expect(actual).toHaveLength(expectedActive)
            expect(actual.every(session => session.status === 'idle')).toBe(true)
          }
          checked += 1
        } finally {
          fixture.manager.dispose()
        }
      }
    }
    // Then all 162 finite-state traces satisfy the reference admission and eviction semantics
    expect(checked).toBe(162)
  })

  it('operator snapshot and change listeners expose open transcript seqs and entry turns during real session turns', async () => {
    // Given a started persistent session and a recorded change listener
    const fixture = makeFixture()
    const handle = await fixture.manager.start(fixture.profile, fixture.adapter)
    const changed: string[] = []
    const off = fixture.manager.onSessionChange(id => { changed.push(id) })
    // When a turn streams a thought delta and a tool update before settling
    const turnPromise = fixture.manager.turn(handle.id, '检查代码')
    fixture.drivers[0]?.delta('thought', '先看结构')
    const mid = fixture.manager.sessionSnapshot(handle.id)
    fixture.drivers[0]?.tool({ id: 'tool-1', title: 'ls', status: 'completed' })
    const afterTool = fixture.manager.sessionSnapshot(handle.id)
    fixture.drivers[0]?.resolve({ ok: true, text: '完成' })
    await turnPromise
    off()
    // Then snapshot open seqs track only open thought entries and entry turns tag each entry with its harness turn
    expect(mid?.openSeqs).toHaveLength(1)
    const thoughtEntry = mid?.view.transcript.find(entry => entry.kind === 'thought')
    expect(mid?.openSeqs).toEqual([thoughtEntry?.seq])
    expect(mid?.entryTurns.get(thoughtEntry?.seq ?? -1)).toBe(1)
    expect(afterTool?.openSeqs).toEqual([])
    expect(changed.length).toBeGreaterThan(0)
    expect(changed.every(id => id === handle.id)).toBe(true)
    expect(fixture.manager.sessionSnapshot('missing')).toBeUndefined()
  })

  it('operator starts a persistent session that reports its native id and stays open for follow-ups', async () => {
    // Given a protocol adapter and a default auto-permission profile, When a session starts, Then it becomes idle with metadata and can accept a turn.
    const fixture = makeFixture()
    const handle = await fixture.manager.start(fixture.profile, fixture.adapter, { parentSessionId: 'sess-1', callId: 'call-1' })
    const view = fixture.manager.get(handle.id)
    expect(view).toMatchObject({
      profileId: 'fake', profileName: 'Fake CLI', adapter: 'fake', transport: 'local', status: 'idle',
      permissions: 'auto', protocol: 'acp', cwd: '/work', parentSessionId: 'sess-1', callId: 'call-1',
      nativeSessionId: 'native-session-1', canFollowUp: true,
    })
    expect(fixture.drivers[0]?.started).toBe(true)
    expect(fixture.manager.live({ callId: 'call-1' }).map(item => item.id)).toEqual([handle.id])
    expect(fixture.manager.live({ parentSessionId: 'other' })).toEqual([])
    expect(fixture.manager.live({ id: 'missing' })).toEqual([])
  })

  it('operator collects streamed assistant, thought and tool updates into one transcript', async () => {
    // Given an idle session, When a turn streams deltas and tool updates before completing, Then the transcript preserves their order and final text.
    const fixture = makeFixture()
    const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
    const driver = fixture.drivers[0]!
    const turn = fixture.manager.turn(id, 'Hello harness')
    expect(fixture.manager.get(id)?.status).toBe('running')
    driver.delta('assistant', 'Hel')
    driver.delta('assistant', 'lo')
    driver.message('assistant', 'Hello harness complete')
    driver.delta('thought', 'thinking about it')
    driver.tool({ id: 'tool-1', title: 'Read file', kind: 'read', status: 'in_progress', summary: 'README.md' })
    driver.tool({ id: 'tool-1', title: 'Read file', kind: 'read', status: 'completed', summary: 'README.md', content: 'ok' })
    driver.message('assistant', 'Final answer')
    driver.resolve({ ok: true, text: 'Final answer' })
    const outcome = await turn
    expect(outcome).toEqual({ ok: true, text: 'Final answer' })
    const view = fixture.manager.get(id)!
    expect(view.status).toBe('idle')
    expect(view.canFollowUp).toBe(true)
    expect(view.transcript.map(entry => entry.kind)).toEqual(['user', 'assistant', 'thought', 'tool', 'assistant'])
    expect(view.transcript[0]).toMatchObject({ kind: 'user', text: 'Hello harness' })
    expect(view.transcript[1]).toMatchObject({ kind: 'assistant', text: 'Hello harness complete' })
    expect(view.transcript[2]).toMatchObject({ kind: 'thought', text: 'thinking about it' })
    expect(view.transcript[3]?.tool).toMatchObject({ id: 'tool-1', title: 'Read file', status: 'completed', summary: 'README.md', content: 'ok' })
    expect(view.transcript[4]).toMatchObject({ kind: 'assistant', text: 'Final answer' })
  })

  it('operator accepts sequential follow-up turns and refuses a second turn while one runs', async () => {
    // Given a session with one completed turn, When a follow-up is sent while idle, Then it runs; a concurrent second send is refused as busy.
    const fixture = makeFixture()
    const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
    const driver = fixture.drivers[0]!
    const first = fixture.manager.turn(id, 'first')
    expect(await codeOf(() => fixture.manager.turn(id, 'busy'))).toBe('harness-session-busy')
    expect(() => fixture.manager.send(id, 'busy')).toThrow(AgentsError)
    driver.resolve({ ok: true, text: 'one' })
    await first
    const snapshot = fixture.manager.send(id, 'second')
    expect(snapshot.status).toBe('running')
    expect(snapshot.transcript.at(-1)).toMatchObject({ kind: 'user', text: 'second' })
    expect(driver.prompts).toEqual(['first', 'second'])
    driver.resolve({ ok: true, text: 'two' })
    await Promise.resolve()
    await Promise.resolve()
    expect(fixture.manager.get(id)?.status).toBe('idle')
    expect(fixture.manager.get(id)?.transcript.filter(entry => entry.kind === 'user').map(entry => entry.text)).toEqual(['first', 'second'])
  })

  it('operator auto-approves permission requests in auto mode without parking the session', async () => {
    // Given an auto-permission profile, When the driver asks for permission, Then the manager answers with the one-off allow option immediately and does not persist allow-always.
    const fixture = makeFixture()
    const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
    const driver = fixture.drivers[0]!
    const turn = fixture.manager.turn(id, 'go')
    driver.permission(allowViews)
    expect(fixture.manager.get(id)?.status).toBe('running')
    expect(fixture.manager.get(id)?.permission).toBeUndefined()
    expect(driver.permissions).toEqual([{ requestId: 'perm-1', optionId: 'allow-once' }])
    driver.resolve({ ok: true, text: 'done' })
    await turn
  })

  it('operator parks a chooser permission request in auto mode instead of guessing one allow option', async () => {
    // Given an auto-permission profile and a permission request carrying two allow_once choices, When the driver asks, Then the manager parks it for a human choice and answers only the selected option.
    const fixture = makeFixture()
    const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
    const driver = fixture.drivers[0]!
    const turn = fixture.manager.turn(id, 'choose')
    driver.permission({
      requestId: 'perm-choice',
      title: 'Choose a mode',
      options: [
        { optionId: 'choice-a', name: 'Mode A', kind: 'allow_once' },
        { optionId: 'choice-b', name: 'Mode B', kind: 'allow_once' },
      ],
    })
    expect(fixture.manager.get(id)).toMatchObject({ status: 'waiting-permission', permission: { requestId: 'perm-choice' } })
    expect(driver.permissions).toEqual([])
    const answered = await fixture.manager.respondPermission(id, 'perm-choice', 'choice-b')
    expect(answered.status).toBe('running')
    expect(driver.permissions).toEqual([{ requestId: 'perm-choice', optionId: 'choice-b' }])
    driver.resolve({ ok: true, text: 'done' })
    await turn
  })

  it('operator auto-rejects in auto mode when a permission request offers no allow option', async () => {
    // Given an auto-permission profile and a request with only reject options, When the driver asks, Then the manager answers reject_once without parking the session.
    const fixture = makeFixture()
    const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
    const driver = fixture.drivers[0]!
    const turn = fixture.manager.turn(id, 'deny')
    driver.permission({
      requestId: 'perm-deny',
      title: 'Denied request',
      options: [
        { optionId: 'deny-always', name: 'Deny always', kind: 'reject_always' },
        { optionId: 'deny-once', name: 'Deny once', kind: 'reject_once' },
      ],
    })
    expect(fixture.manager.get(id)?.status).toBe('running')
    expect(driver.permissions).toEqual([{ requestId: 'perm-deny', optionId: 'deny-always' }])
    driver.resolve({ ok: true, text: 'done' })
    await turn
  })

  it('operator parks a manual permission request until the answered option matches the offered list', async () => {
    // Given a manual-permission profile, When the driver asks for permission, Then the session waits and only a matching option is accepted.
    const fixture = makeFixture({ profile: { permissions: 'manual' } })
    const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
    const driver = fixture.drivers[0]!
    const turn = fixture.manager.turn(id, 'go')
    driver.permission(allowViews)
    const waiting = fixture.manager.get(id)!
    expect(waiting.status).toBe('waiting-permission')
    expect(waiting.permission).toMatchObject({ requestId: 'perm-1', title: 'Run a shell command', summary: 'rm -rf build' })
    expect(await codeOf(() => fixture.manager.respondPermission(id, 'wrong', 'allow-once'))).toBe('harness-permission-unknown')
    expect(await codeOf(() => fixture.manager.respondPermission(id, 'perm-1', 'bogus'))).toBe('harness-permission-unknown')
    expect(await codeOf(() => fixture.manager.turn(id, 'blocked'))).toBe('harness-session-busy')
    const answered = await fixture.manager.respondPermission(id, 'perm-1', 'allow-once')
    expect(answered.status).toBe('running')
    expect(answered.permission).toBeUndefined()
    expect(driver.permissions).toEqual([{ requestId: 'perm-1', optionId: 'allow-once' }])
    driver.resolve({ ok: true, text: 'done' })
    await turn
  })

  it('operator cancels an active turn and keeps the session usable', async () => {
    // Given a running turn, When the operator cancels, Then the turn settles aborted and a follow-up still runs.
    const fixture = makeFixture()
    const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
    const driver = fixture.drivers[0]!
    const turn = fixture.manager.turn(id, 'long task')
    const snap = await fixture.manager.cancel(id)
    expect(driver.cancels).toBe(1)
    const outcome = await turn
    expect(outcome.ok).toBe(false)
    expect(outcome.aborted).toBe(true)
    expect(snap.id).toBe(id)
    const view = fixture.manager.get(id)!
    expect(view.status).toBe('idle')
    expect(view.transcript.at(-1)).toMatchObject({ kind: 'status', text: 'the turn was cancelled' })
    const again = fixture.manager.turn(id, 'again')
    driver.resolve({ ok: true, text: 'ok' })
    expect((await again).ok).toBe(true)
  })

  it('operator times out a turn through the profile timeout and records the diagnostic', async () => {
    // Given a profile timeout, When the driver does not finish in time, Then the turn settles as a timeout and the session returns to idle.
    const fixture = makeFixture({ profile: { timeoutMs: 25 } })
    const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
    const outcome = await fixture.manager.turn(id, 'slow')
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toContain('timed out after 25 ms')
    const view = fixture.manager.get(id)!
    expect(view.status).toBe('idle')
    expect(view.transcript.at(-1)?.text).toContain('timed out after 25 ms')
  })

  it('operator marks a session failed when the process exits mid-turn or while idle', async () => {
    // Given a running session, When its process exits, Then the turn fails and the session refuses follow-ups but stays visible for a while.
    const fixture = makeFixture()
    const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
    const turn = fixture.manager.turn(id, 'work')
    fixture.stdios[0]!.exit({ code: 3 })
    const outcome = await turn
    expect(outcome.ok).toBe(false)
    const failed = fixture.manager.get(id)!
    expect(failed.status).toBe('failed')
    expect(failed.canFollowUp).toBe(false)
    expect(failed.lastError).toContain('the harness process exited')
    expect(await codeOf(() => fixture.manager.turn(id, 'more'))).toBe('harness-session-closed')
    const idle = makeFixture()
    const second = await idle.manager.start(idle.profile, idle.adapter)
    idle.stdios[0]!.exit({ code: 2 })
    expect(idle.manager.get(second.id)?.status).toBe('failed')
    expect(idle.manager.get(second.id)?.lastError).toContain('exited unexpectedly')
  })

  it('operator records a failed start and closes the transport before rethrowing', async () => {
    // Given a driver whose handshake throws, When the session starts, Then it rejects as harness-start-failed and the failed snapshot explains why.
    const fixture = makeFixture({ failStart: true })
    expect(await codeOf(() => fixture.manager.start(fixture.profile, fixture.adapter, { callId: 'call-x' }))).toBe('harness-start-failed')
    const [view] = fixture.manager.live({ callId: 'call-x' })
    expect(view?.status).toBe('failed')
    expect(view?.lastError).toContain('handshake refused')
    expect(view?.canFollowUp).toBe(false)
    expect(fixture.drivers[0]?.closed).toBe(1)
    expect(fixture.stdios[0]?.closed).toBe(true)
  })

  it('operator closes a session on request and refuses further turns', async () => {
    // Given an idle session, When it is closed, Then it leaves the follow-up state, closes its driver and transport, and rejects new turns.
    const fixture = makeFixture()
    const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
    await fixture.manager.close(id)
    const closed = fixture.manager.get(id)!
    expect(closed.status).toBe('closed')
    expect(closed.canFollowUp).toBe(false)
    expect(fixture.drivers[0]?.closed).toBe(1)
    expect(fixture.stdios[0]?.closed).toBe(true)
    expect(await codeOf(() => fixture.manager.turn(id, 'late'))).toBe('harness-session-closed')
    expect(await codeOf(() => fixture.manager.close('missing'))).toBe('harness-session-not-found')
  })

  it('operator evicts the oldest idle session at capacity and refuses when none is idle', async () => {
    // Given a one-session cap, When a second session starts, Then an idle session is evicted first; a running one blocks the start.
    const idleFixture = makeFixture({ maxSessions: 1 })
    const first = await idleFixture.manager.start(idleFixture.profile, idleFixture.adapter)
    const second = await idleFixture.manager.start(idleFixture.profile, idleFixture.adapter)
    expect(idleFixture.manager.get(first.id)).toBeUndefined()
    expect(idleFixture.manager.get(second.id)?.status).toBe('idle')
    const busyFixture = makeFixture({ maxSessions: 1 })
    const running = await busyFixture.manager.start(busyFixture.profile, busyFixture.adapter)
    const turn = busyFixture.manager.turn(running.id, 'keep busy')
    expect(await codeOf(() => busyFixture.manager.start(busyFixture.profile, busyFixture.adapter))).toBe('harness-session-limit')
    busyFixture.drivers[0]!.resolve({ ok: true, text: 'done' })
    await turn
  })

  it('operator tags an activation name and filters live snapshots by every query field', async () => {
    // Given two sessions with distinct metadata, When tagged and queried, Then only matching snapshots are returned newest first.
    const fixture = makeFixture()
    const one = await fixture.manager.start(fixture.profile, fixture.adapter, { parentSessionId: 'sess-a', callId: 'call-a' })
    const two = await fixture.manager.start({ ...fixture.profile, id: 'fake-2' }, fixture.adapter, { parentSessionId: 'sess-b', runId: 'run-b' })
    expect(fixture.manager.live({}).map(view => view.id)).toEqual([two.id, one.id])
    fixture.manager.tagActivation({ callId: 'call-a', parentSessionId: 'sess-a' }, 'activation-a')
    expect(fixture.manager.get(one.id)?.activationName).toBe('activation-a')
    expect(fixture.manager.live({ parentSessionId: 'sess-b' }).map(view => view.id)).toEqual([two.id])
    expect(fixture.manager.live({ runId: 'run-b' }).map(view => view.id)).toEqual([two.id])
    expect(fixture.manager.live({ profileId: 'fake-2' }).map(view => view.id)).toEqual([two.id])
  })

  it('operator disposes every session and its transport on host unload', async () => {
    // Given an active session, When the manager disposes, Then the registry empties, the driver closes and the stdio is closed.
    const fixture = makeFixture()
    const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
    fixture.manager.dispose()
    expect(fixture.manager.live({})).toEqual([])
    expect(await codeOf(() => fixture.manager.turn(id, 'after'))).toBe('harness-session-not-found')
    expect(fixture.drivers[0]?.closed).toBe(1)
    expect(fixture.stdios[0]?.closed).toBe(true)
    fixture.manager.dispose()
  })

  it('operator removes a closed snapshot after the retention window', async () => {
    // Given a short closed-session retention, When the window passes, Then the snapshot disappears from live queries.
    vi.useFakeTimers()
    try {
      const fixture = makeFixture({ closedTtlMs: 30 })
      const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
      await fixture.manager.close(id)
      expect(fixture.manager.get(id)?.status).toBe('closed')
      await vi.advanceTimersByTimeAsync(40)
      expect(fixture.manager.get(id)).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('operator queues concurrent permission requests and lets each be answered once', async () => {
    // Given a manual session with two pending permissions, When the second is answered first, Then the first stays surfaced until answered and both reach the driver.
    const fixture = makeFixture({ profile: { permissions: 'manual' } })
    const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
    const driver = fixture.drivers[0]!
    const turn = fixture.manager.turn(id, 'run two tools')
    driver.permission({ ...allowViews, requestId: 'perm-a', title: 'First request' })
    driver.permission({ ...allowViews, requestId: 'perm-b', title: 'Second request' })
    expect(fixture.manager.get(id)).toMatchObject({ status: 'waiting-permission', permission: { requestId: 'perm-a' } })
    await fixture.manager.respondPermission(id, 'perm-b', 'allow-once')
    expect(fixture.manager.get(id)).toMatchObject({ status: 'waiting-permission', permission: { requestId: 'perm-a' } })
    await fixture.manager.respondPermission(id, 'perm-a', 'reject')
    expect(fixture.manager.get(id)?.status).toBe('running')
    expect(fixture.manager.get(id)?.permission).toBeUndefined()
    expect(driver.permissions).toEqual([
      { requestId: 'perm-b', optionId: 'allow-once' },
      { requestId: 'perm-a', optionId: 'reject' },
    ])
    expect(await codeOf(() => fixture.manager.respondPermission(id, 'perm-a', 'reject'))).toBe('harness-permission-unknown')
    driver.resolve({ ok: true, text: 'done' })
    expect((await turn).ok).toBe(true)
  })

  it('operator cancels a pending permission when the CLI withdraws it', async () => {
    // Given a manual session with two pending permissions, When the driver withdraws both, Then the status returns to running without an answer.
    const fixture = makeFixture({ profile: { permissions: 'manual' } })
    const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
    const driver = fixture.drivers[0]!
    const turn = fixture.manager.turn(id, 'work')
    driver.permission({ ...allowViews, requestId: 'perm-a' })
    driver.permission({ ...allowViews, requestId: 'perm-b' })
    driver.cancelPermission('perm-a')
    expect(fixture.manager.get(id)).toMatchObject({ status: 'waiting-permission', permission: { requestId: 'perm-b' } })
    driver.cancelPermission('perm-b')
    expect(fixture.manager.get(id)?.status).toBe('running')
    expect(fixture.manager.get(id)?.permission).toBeUndefined()
    driver.resolve({ ok: true, text: 'done' })
    await turn
  })

  it('operator closes a timed-out session whose CLI ignores cancel', async () => {
    // Given a profile timeout and a driver that never settles its prompt, When the timeout and cancel grace pass, Then the turn settles, the session fails and its transport closes.
    const base = makeFixture()
    const stdio = new FakeStdio()
    let closed = 0
    const manager = new HarnessSessionManager({
      transport: { async open() { return { cwd: '/work', stdio } } },
      driverFactory: () => ({
        kind: 'acp',
        sessionId: 'stuck-1',
        start: async () => undefined,
        prompt: () => new Promise<HarnessTurnOutcome>(() => undefined),
        cancel: async () => undefined,
        respondPermission: () => undefined,
        close: async () => { closed += 1 },
      }),
      cancelGraceMs: 5,
      idleTtlMs: 60_000,
      closedTtlMs: 60_000,
    })
    const { id } = await manager.start({ ...base.profile, timeoutMs: 5 }, base.adapter)
    const outcome = await manager.turn(id, 'hang')
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toContain('timed out')
    expect(manager.get(id)?.status).toBe('failed')
    expect(closed).toBe(1)
    expect(stdio.closed).toBe(true)
    manager.dispose()
  })

  it('operator enforces the live session cap across concurrent starts', async () => {
    // Given a cap of two and a deferred transport, When three starts overlap, Then two reserve slots and the third refuses as harness-session-limit.
    const base = makeFixture()
    const opens: Array<() => void> = []
    const manager = new HarnessSessionManager({
      transport: {
        open: () => new Promise((resolve) => {
          opens.push(() => { resolve({ cwd: '/work', stdio: new FakeStdio() }) })
        }),
      },
      driverFactory: ctx => new FakeDriver(ctx, 'acp'),
      maxSessions: 2,
      idleTtlMs: 60_000,
      closedTtlMs: 60_000,
    })
    const first = manager.start(base.profile, base.adapter)
    const second = manager.start(base.profile, base.adapter)
    const third = manager.start(base.profile, base.adapter)
    expect(await codeOf(() => third)).toBe('harness-session-limit')
    expect(opens).toHaveLength(2)
    for (const open of opens.splice(0)) open()
    await Promise.all([first, second])
    expect(manager.live({})).toHaveLength(2)
    manager.dispose()
  })

  it('operator closes the transport when a session process exits while idle', async () => {
    // Given an idle session, When its process exits unexpectedly, Then the session fails and its stdio is closed for remote cleanup.
    const fixture = makeFixture()
    const { id } = await fixture.manager.start(fixture.profile, fixture.adapter)
    const stdio = fixture.stdios[0]!
    stdio.exit({ code: 2 })
    expect(fixture.manager.get(id)?.status).toBe('failed')
    expect(stdio.closed).toBe(true)
  })

  it('operator refuses a disabled profile and an adapter without a protocol', async () => {
    // Given a disabled profile, When it starts, Then it is refused as harness-disabled; an adapter with no protocol is refused as unavailable.
    const fixture = makeFixture({ profile: { enabled: false } })
    expect(await codeOf(() => fixture.manager.start(fixture.profile, fixture.adapter))).toBe('harness-disabled')
    const noProtocol: HarnessAdapter = { id: 'plain', label: 'Plain', description: 'No protocol', defaultCommand: 'plain', invocation: () => ({ argv: ['plain'] }), interpret: () => ({ ok: true, text: '' }) }
    expect(await codeOf(() => fixture.manager.start({ ...fixture.profile, enabled: true }, noProtocol))).toBe('harness-adapter-unavailable')
  })
})
