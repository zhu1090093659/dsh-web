import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'
import { afterEach, describe, expect, it } from 'vitest'
import { HostTaskLedger } from '../src/host-ledger.ts'
import { TaskBoardHostService, type HostTimerFace } from '../src/host-service.ts'
import { PowerInhibitor } from '../src/power-inhibitor.ts'
import { createTask, startExecution } from '../src/core/tasks.ts'
import { fixtureWorkspaces } from './workspace-fixture.ts'

const NOW = 1_700_000_000_000
const roots: string[] = []
const services: TaskBoardHostService[] = []
const ledgers: HostTaskLedger[] = []

afterEach(() => {
  for (const service of services.splice(0).reverse()) service.dispose()
  for (const ledger of ledgers.splice(0).reverse()) ledger.dispose()
  for (const dir of roots.splice(0).reverse()) rmSync(dir, { recursive: true, force: true })
})

function flushAsync(): Promise<void> {
  return new Promise(resolve => { setImmediate(resolve) })
}

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-task-board-qresume-'))
  roots.push(dir)
  return dir
}

function openLedger(dir: string): HostTaskLedger {
  const ledger = new HostTaskLedger(dir)
  ledgers.push(ledger)
  return ledger
}

function record(type: string, seq: number, time: number, data: unknown): unknown {
  return { type: 'event', event: { type, seq, time, data } }
}

interface WireCall {
  namespace: string
  method: string
  args: Record<string, unknown>
}

interface BenchState {
  running: boolean
  inboxPending: boolean
  followFails: boolean
  resumeFails: boolean
  precheckFails: boolean
  resumeAbsent: boolean
  records: unknown[]
  listCalls: number
  projectionsCalls: number
  prompts: Array<Record<string, unknown>>
  resumes: string[]
  intervalCb?: (() => void) | undefined
}

function makeGateway(state: BenchState, onResume?: () => void): unknown {
  return {
    async invoke(request: WireCall): Promise<unknown> {
      const { namespace, method, args } = request
      if (namespace === 'agentPresets' && method === 'list') return { presets: [] }
      if (namespace === 'session' && method === 'list') {
        state.listCalls += 1
        return { items: [{ sessionId: 'session-a', running: state.running }] }
      }
      if (namespace === 'session' && method === 'projections') {
        state.projectionsCalls += 1
        if (state.precheckFails) throw new Error('projections temporarily unavailable')
        const pending = state.inboxPending ? [{ id: 'msg-queued-1' }] : []
        return { asOfSeq: 2, values: { inbox: { 'next-turn': pending, 'next-step': [] } } }
      }
      if (namespace === 'session' && method === 'resumeQueue') {
        const sessionId = String((args.request as Record<string, unknown>).sessionId)
        state.resumes.push(sessionId)
        if (state.resumeAbsent) {
          throw Object.assign(new Error('no active Remote method exports session/resumeQueue'), { code: 'gateway/invocation-unavailable' })
        }
        if (state.resumeFails) throw Object.assign(new Error('queue resume refused'), { code: 'session/agent-busy' })
        onResume?.()
        return { accepted: true }
      }
      if (namespace === 'session' && method === 'prompt') {
        state.prompts.push(args.request as Record<string, unknown>)
        return { accepted: true }
      }
      if (namespace === 'session' && method === 'create') return { sessionId: 'session-a' }
      if (namespace === 'session' && method === 'rename') return { title: 'Stalled card' }
      throw new Error('unexpected invoke ' + namespace + '/' + method)
    },
    async stream(request: WireCall): Promise<AsyncIterable<unknown>> {
      if (request.namespace !== 'session' || request.method !== 'follow') throw new Error('unexpected stream')
      const fail = state.followFails
      const records = state.records
      return (async function* () {
        if (fail) throw new Error('history offline')
        yield { type: 'snapshot', header: {}, cursor: 10, records, hasMore: false, projections: {} }
      })()
    },
  }
}

function timersProbe(state: BenchState): HostTimerFace {
  return {
    timeout: () => () => {},
    interval: (callback) => {
      state.intervalCb = callback
      return () => { state.intervalCb = undefined }
    },
  }
}

function makeServiceBench(options: {
  running?: boolean
  inboxPending?: boolean
  records?: unknown[]
  followFails?: boolean
  resumeFails?: boolean
  precheckFails?: boolean
  resumeAbsent?: boolean
} = {}, ledgerDir: string = makeTempRoot(), skipSeed = false) {
  const ledger = openLedger(ledgerDir)
  if (!skipSeed) {
    const base = createTask({ title: 'Stalled card', description: '', prompt: 'do stalled work' }, NOW - 1000, 'task-a')
    const opened = startExecution(base, NOW, 'execution-a').task
    const imported = {
      ...opened,
      status: 'running' as const,
      executions: opened.executions.map(execution => ({ ...execution, sessionId: 'session-a' })),
    }
    ledger.applyRequest('import', { kind: 'import', sourceId: 'browser', tasks: [imported] })
  }
  const state: BenchState = {
    running: options.running ?? false,
    inboxPending: options.inboxPending ?? true,
    followFails: options.followFails ?? false,
    resumeFails: options.resumeFails ?? false,
    precheckFails: options.precheckFails ?? false,
    resumeAbsent: options.resumeAbsent ?? false,
    records: options.records ?? [],
    listCalls: 0,
    projectionsCalls: 0,
    prompts: [],
    resumes: [],
    intervalCb: undefined,
  }
  const gateway = makeGateway(state)
  const service = new TaskBoardHostService(gateway as TypertGateway, {
    ledger,
    power: new PowerInhibitor({ platform: 'linux' }),
    timers: timersProbe(state),
    workspaceRegistry: fixtureWorkspaces(),
    commandDispatcher: { execute: async () => ({ kind: 'success' as const }) },
    now: () => NOW + 100_000,
  })
  services.push(service)
  const poll = async (): Promise<void> => {
    await (service as unknown as { pollSessions(): Promise<boolean> }).pollSessions()
  }
  return { ledger, state, service, poll }
}

describe('task-board host-service stalled queue recovery wiring', () => {
  it('user polling an open pending execution on an idle session with pending inbox calls session/resumeQueue once and reuses sessions list', async () => {
    // Given a persisted open execution whose history is clean-pending, session idle, and inbox non-empty
    const bench = makeServiceBench()

    // When two sequential polls and two concurrent polls run
    await bench.poll()
    await bench.poll()
    await Promise.all([bench.poll(), bench.poll()])

    // Then session/resumeQueue fired exactly once while session/list ran once per poll (4 polls -> 4 list reads)
    expect(bench.state.resumes).toEqual(['session-a'])
    expect(bench.state.listCalls).toBe(4)
    expect(bench.ledger.runtimeView().openExecutions).toHaveLength(1)
    expect(bench.state.prompts).toEqual([])
  })

  it('user startup recovery via start() and recurring timer resumes a persisted stalled idle queue without repeating every cadence', async () => {
    // Given a ledger persisted with a running execution and closed cleanly before Host restart
    const dir = makeTempRoot()
    const seedLedger = openLedger(dir)
    const base = createTask({ title: 'Stalled card', description: '', prompt: 'do stalled work' }, NOW - 1000, 'task-a')
    const opened = startExecution(base, NOW, 'execution-a').task
    const imported = {
      ...opened,
      status: 'running' as const,
      executions: opened.executions.map(execution => ({ ...execution, sessionId: 'session-a' })),
    }
    seedLedger.applyRequest('import', { kind: 'import', sourceId: 'browser', tasks: [imported] })
    seedLedger.dispose()

    // And a fresh service reopens that persisted ledger from disk
    const bench = makeServiceBench({}, dir, true)
    expect(bench.ledger.state().tasks).toHaveLength(1)
    expect(bench.ledger.state().tasks[0]?.status).toBe('running')

    // When service.start() runs its boot recovery poll and then two timer intervals fire
    bench.service.start()
    await flushAsync()
    bench.state.intervalCb?.()
    await flushAsync()
    bench.state.intervalCb?.()
    await flushAsync()

    // Then startup recovery and interval polls reached session/resumeQueue once for the same stall and card stays open
    expect(bench.state.resumes).toEqual(['session-a'])
    expect(bench.state.listCalls).toBe(3)
    expect(bench.ledger.state().tasks[0]?.status).toBe('running')
  })

  it('operator settleable old turn/end is read and settled by inspect before any queue resume runs', async () => {
    // Given an idle session whose history already holds a completed turn/end at or after startedAt
    const bench = makeServiceBench({
      records: [
        record('turn/start', 1, NOW + 10, { turn: 1 }),
        record('turn/end', 2, NOW + 50, { turn: 1, reason: { kind: 'completed' } }),
      ],
      inboxPending: true,
    })

    // When the poll reconciles executions
    await bench.poll()

    // Then execution settled as succeeded from history and session/resumeQueue was never called
    expect(bench.ledger.runtimeView().openExecutions).toEqual([])
    expect(bench.ledger.state().tasks[0]?.executions[0]?.result).toBe('succeeded')
    expect(bench.state.resumes).toEqual([])
  })

  it('operator unreadable history never triggers queue resume and keeps the bounded failure semantics', async () => {
    // Given a running execution whose follow stream always throws and whose inbox has pending items
    const bench = makeServiceBench({ followFails: true, inboxPending: true })

    // When the first poll runs
    await bench.poll()

    // Then first poll keeps execution running and never called resumeQueue
    expect(bench.ledger.state().tasks[0]?.status).toBe('running')
    expect(bench.state.resumes).toEqual([])

    // When 30 more polls run
    for (let index = 0; index < 30; index += 1) await bench.poll()

    // Then after the original bounded streak the execution fails on unreadable history with zero resume calls
    const task = bench.ledger.state().tasks[0]
    expect(task?.status).toBe('failed')
    expect(task?.executions[0]?.error).toContain('the outcome cannot be determined')
    expect(bench.state.resumes).toEqual([])
  })

  it('operator queue resume failure keeps execution pending and never repeats wake RPC on subsequent polls', async () => {
    // Given a stalled idle queue where session/resumeQueue always rejects with session/agent-busy
    const bench = makeServiceBench({ resumeFails: true })

    // When four polls run
    await bench.poll()
    await bench.poll()
    await bench.poll()
    await bench.poll()

    // Then wake RPC was attempted once, execution stayed pending, and no prompt was inserted
    expect(bench.state.resumes).toEqual(['session-a'])
    expect(bench.ledger.state().tasks[0]?.status).toBe('running')
    expect(bench.ledger.runtimeView().openExecutions).toHaveLength(1)
    expect(bench.state.prompts).toEqual([])

    // When a fifth poll runs after the business refusal
    await bench.poll()

    // Then the attempted marker throttles wake RPC and still leaves the card running
    expect(bench.state.resumes).toEqual(['session-a'])
    expect(bench.state.prompts).toEqual([])
  })

  it('operator transient precheck failure is not marked attempted and the next poll resumes the stalled queue', async () => {
    // Given a stalled idle queue whose first inbox precheck fails transiently
    const bench = makeServiceBench({ precheckFails: true })

    // When the first poll runs with precheck failing and a second poll runs after precheck recovers
    await bench.poll()
    const resumesAfterFirst = [...bench.state.resumes]
    const statusAfterFirst = bench.ledger.state().tasks[0]?.status
    bench.state.precheckFails = false
    await bench.poll()

    // Then the first poll issued no wake RPC and kept pending, while the second poll resumed the queue once without prompt
    expect(resumesAfterFirst).toEqual([])
    expect(statusAfterFirst).toBe('running')
    expect(bench.state.resumes).toEqual(['session-a'])
    expect(bench.ledger.state().tasks[0]?.status).toBe('running')
    expect(bench.ledger.runtimeView().openExecutions).toHaveLength(1)
    expect(bench.state.prompts).toEqual([])
  })

  it('operator old host without session/resumeQueue never calls prompt and caches absence across polls', async () => {
    // Given a stalled idle queue on a host that answers invocation-unavailable for session/resumeQueue
    const bench = makeServiceBench({ resumeAbsent: true })

    // When three polls run
    await bench.poll()
    await bench.poll()
    await bench.poll()

    // Then only the first poll probed projections and resumeQueue, and all later polls short-circuited with zero prompt or error state change
    expect(bench.state.resumes).toEqual(['session-a'])
    expect(bench.state.projectionsCalls).toBe(1)
    expect(bench.state.prompts).toEqual([])
    expect(bench.ledger.state().tasks[0]?.status).toBe('running')
    expect(bench.ledger.runtimeView().openExecutions).toHaveLength(1)
  })

  it('operator queue drain re-arms future stall recovery and a normal card run prompt never calls resumeQueue', async () => {
    // Given a first stall that was resumed once
    const bench = makeServiceBench()
    await bench.poll()
    await bench.poll()
    expect(bench.state.resumes).toEqual(['session-a'])

    // When the inbox drains and later receives a new queued prompt that also stalls
    bench.state.inboxPending = false
    await bench.poll()
    expect(bench.state.resumes).toEqual(['session-a'])
    bench.state.inboxPending = true
    await bench.poll()

    // Then the drained episode cleared and the new stall was resumed once (2 total)
    expect(bench.state.resumes).toEqual(['session-a', 'session-a'])

    // And a fresh board with its own gateway runs a new card via session/prompt
    const normalLedger = openLedger(makeTempRoot())
    const normalState: BenchState = {
      running: false, inboxPending: false, followFails: false, resumeFails: false, precheckFails: false, resumeAbsent: false, records: [],
      listCalls: 0, projectionsCalls: 0, prompts: [], resumes: [], intervalCb: undefined,
    }
    const normalService = new TaskBoardHostService(makeGateway(normalState) as TypertGateway, {
      ledger: normalLedger,
      power: new PowerInhibitor({ platform: 'linux' }),
      timers: { timeout: () => () => {}, interval: () => () => {} },
      workspaceRegistry: fixtureWorkspaces(),
      commandDispatcher: { execute: async () => ({ kind: 'success' as const }) },
      now: () => NOW,
    })
    services.push(normalService)
    normalLedger.applyRequest('create', { kind: 'create', id: 'normal-card', input: { title: 'Fresh card', description: '', prompt: 'brand new instruction' } })
    normalService.apply('req-normal-1', { kind: 'run', taskId: 'normal-card' })
    await flushAsync()
    await flushAsync()

    // Then the fresh run issued exactly one non-empty prompt on its own session and zero session/resumeQueue calls
    expect(normalState.prompts).toHaveLength(1)
    expect(normalState.prompts[0]?.sessionId).toBe('session-a')
    expect(JSON.stringify(normalState.prompts)).toContain('brand new instruction')
    expect(normalState.resumes).toEqual([])
  })
})
