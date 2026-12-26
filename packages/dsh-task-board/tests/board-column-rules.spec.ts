import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'
import { afterEach, describe, expect, it } from 'vitest'
import { HostTaskLedger } from '../src/host-ledger.ts'
import { TaskBoardHostService, type HostTimerFace } from '../src/host-service.ts'
import { PowerInhibitor } from '../src/power-inhibitor.ts'
import { hasOpenExecution, type TaskRecord } from '../src/core/tasks.ts'
import { BOARD_REVIEW_HOLD_MS, planParallelTopUp } from '../src/core/board-rules.ts'
import { sharedBoardFilePath } from '../src/host/shared-board-store.ts'
import { fixtureWorkspaces } from './workspace-fixture.ts'

const NOW = 1_700_000_000_000
const roots: string[] = []

afterEach(() => {
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

interface FakeSession {
  sessionId: string
  running: boolean
  title?: string
  cwd?: string
  blank?: boolean
  parentSessionId?: string
  pendingInput?: string[]
  history: Array<{ type: string; seq: number; time: number; data: unknown }>
}

function makeSession(sessionId: string, overrides: Partial<FakeSession> = {}): FakeSession {
  return { sessionId, running: true, history: [], ...overrides }
}

function turnEndHistory(text: string, kind = 'completed', baseTime = NOW + 100): FakeSession['history'] {
  return [
    { type: 'assistant/message', seq: 1, time: baseTime, data: { message: { content: [{ type: 'text', text }] } } },
    { type: 'turn/end', seq: 2, time: baseTime + 10, data: { reason: { kind } } },
  ]
}

function fakeGateway(sessions: Map<string, FakeSession>) {
  const prompts: Array<{ sessionId: string; text: string }> = []
  const resumeCalls: string[] = []
  let created = 0
  const gateway = {
    async invoke(request: { namespace: string; method: string; args: Record<string, unknown> }): Promise<unknown> {
      if (request.namespace === 'agentPresets' && request.method === 'list') return { presets: [{ id: 'liangshen' }] }
      if (request.namespace === 'models' && request.method === 'catalog') return {}
      if (request.namespace !== 'session') throw new Error('unexpected namespace ' + request.namespace)
      const req = (request.args.request ?? {}) as Record<string, unknown>
      if (request.method === 'list') {
        return {
          items: [...sessions.values()].map(s => ({
            sessionId: s.sessionId,
            running: s.running,
            agentAvailable: true,
            updatedAt: NOW,
            blank: s.blank ?? false,
            ...(s.parentSessionId === undefined ? {} : { parentSessionId: s.parentSessionId }),
            ...(s.cwd === undefined ? {} : { cwd: s.cwd }),
            ...(s.title === undefined ? {} : { projections: { kind: 'cached', asOfSeq: 1, values: { title: s.title } } }),
          })),
        }
      }
      if (request.method === 'state') {
        const s = sessions.get(String(req.sessionId))
        return { cursor: 1, active: true, running: s?.running ?? false, queue: [], pendingInput: s?.pendingInput ?? [] }
      }
      if (request.method === 'projections') return { values: { inbox: { 'next-turn': [], 'next-step': [] } } }
      if (request.method === 'events') return { records: [], hasMore: false, cursor: 0 }
      if (request.method === 'create') {
        created += 1
        const sessionId = 'session-new-' + String(created)
        sessions.set(sessionId, makeSession(sessionId, { running: false }))
        return { sessionId }
      }
      if (request.method === 'rename') return {}
      if (request.method === 'prompt') {
        const content = (req.content ?? []) as Array<{ text?: string }>
        prompts.push({ sessionId: String(req.sessionId), text: content[0]?.text ?? '' })
        return { accepted: true }
      }
      if (request.method === 'resumeQueue') {
        resumeCalls.push(String(req.sessionId))
        return {}
      }
      throw new Error('unexpected session method ' + request.method)
    },
    async stream(request: { namespace: string; method: string; args: Record<string, unknown> }) {
      const inner = (request.args.request ?? {}) as { address?: { sessionId?: string } }
      const sessionId = String(inner.address?.sessionId ?? '')
      const s = sessions.get(sessionId)
      const records = (s?.history ?? []).map(event => ({ type: 'event', event }))
      return (async function* () {
        yield { type: 'snapshot', header: {}, cursor: 100, records, hasMore: false, projections: {} }
      })()
    },
  }
  return { gateway: gateway as unknown as TypertGateway, prompts, resumeCalls }
}

function fakeTimers(): HostTimerFace & { delays: number[] } {
  const delays: number[] = []
  return {
    delays,
    timeout(_cb: () => void, delay: number): () => void {
      delays.push(delay)
      return () => {}
    },
    interval(): () => void {
      return () => {}
    },
  }
}

function setup(options: { sharedBoardProjectDir?: string } = {}) {
  let now = NOW
  const dir = tempDir('dsh-col-rules-ledger-')
  const ledger = new HostTaskLedger(dir, () => now)
  const sessions = new Map<string, FakeSession>()
  const gw = fakeGateway(sessions)
  const timers = fakeTimers()
  const service = new TaskBoardHostService(gw.gateway, {
    ledger,
    power: new PowerInhibitor({ platform: 'linux' }),
    now: () => now,
    timers,
    workspaceRegistry: fixtureWorkspaces(),
    sharedBoardProjectDir: options.sharedBoardProjectDir,
  })
  roots.push(dir)
  return {
    ledger, service, sessions, timers, gw,
    setNow: (value: number) => { now = value },
    advance: (ms: number) => { now += ms },
  }
}

function seedRunningCard(ledger: HostTaskLedger, sessions: Map<string, FakeSession>, id: string, sessionId: string): TaskRecord {
  ledger.applyRequest('create-' + id, {
    kind: 'create',
    id,
    input: { title: 'Card ' + id, description: '', prompt: 'Prompt ' + id, workspaceId: 'workspace-fixture' },
  })
  const opened = ledger.applyRequest('run-' + id, { kind: 'run', taskId: id })
  const execution = opened.runs?.[0]?.execution
  if (execution === undefined) throw new Error('expected run opened')
  ledger.attachSession(id, execution.id, sessionId)
  if (!sessions.has(sessionId)) sessions.set(sessionId, makeSession(sessionId))
  return ledger.getTask(id) as TaskRecord
}

async function poll(service: TaskBoardHostService): Promise<void> {
  await (service as unknown as { pollSessions(): Promise<boolean> }).pollSessions()
}

describe('Host board column rules', () => {
  it('operator holds a stopped chat for 4s before moving it to done with lastReply', async () => {
    // Given a running card whose session ended its turn with assistant reply text
    const ctx = setup()
    seedRunningCard(ctx.ledger, ctx.sessions, 't1', 'session-1')
    const s = ctx.sessions.get('session-1') as FakeSession
    s.running = false
    s.history = turnEndHistory('Final words from the agent')

    // When the board polls and immediately after checks the card and again before 4s
    await poll(ctx.service)
    const during = ctx.ledger.getTask('t1') as TaskRecord
    ctx.advance(BOARD_REVIEW_HOLD_MS - 1)
    await ctx.service.flushReviewHold('t1')
    const beforeFour = ctx.ledger.getTask('t1') as TaskRecord

    // Then during the stability window it stays in running (doing), not yet in done
    expect(during.executions.at(-1)?.result).toBe('succeeded')
    expect(typeof during.executions.at(-1)?.endedAt).toBe('number')
    expect(during.status).toBe('running')
    expect(beforeFour.status).toBe('running')
    expect(ctx.timers.delays).toContain(BOARD_REVIEW_HOLD_MS)

    // When the stability window reaches 4 seconds and the hold flushes
    ctx.advance(1)
    await ctx.service.flushReviewHold('t1')
    const after = ctx.ledger.getTask('t1') as TaskRecord

    // Then the card enters done with the lastReply and needsYou cleared
    expect(after.status).toBe('done')
    expect(after.lastReply).toBe('Final words from the agent')
    expect(after.needsYou).toBeUndefined()
    ctx.service.dispose()
  })

  it('operator manual moves during the 4s window win and resumed sessions cancel the hold', async () => {
    // Given two stopped cards in their stability window
    const ctx = setup()
    seedRunningCard(ctx.ledger, ctx.sessions, 'a', 'sess-a')
    seedRunningCard(ctx.ledger, ctx.sessions, 'b', 'sess-b')
    ctx.sessions.get('sess-a')!.running = false
    ctx.sessions.get('sess-a')!.history = turnEndHistory('reply a')
    ctx.sessions.get('sess-b')!.running = false
    ctx.sessions.get('sess-b')!.history = turnEndHistory('reply b')
    await poll(ctx.service)
    expect(ctx.ledger.getTask('a')?.status).toBe('running')

    // When the user moves card a to done and card b resumes working before 4s elapse
    ctx.service.apply('mv-a', { kind: 'move', taskId: 'a', status: 'done' })
    ctx.sessions.get('sess-b')!.running = true
    ctx.advance(BOARD_REVIEW_HOLD_MS + 100)
    await ctx.service.flushReviewHold('a')
    await ctx.service.flushReviewHold('b')

    // Then card a stays done and card b stays running instead of jumping to done
    expect(ctx.ledger.getTask('a')?.status).toBe('done')
    expect(ctx.ledger.getTask('b')?.status).toBe('running')
    ctx.service.dispose()
  })

  it('user blocked sessions stay in doing with needsYou and are never failed or woken from queue', async () => {
    // Given a running card waiting on an approval prompt and one with a blocked turn/end
    const ctx = setup()
    seedRunningCard(ctx.ledger, ctx.sessions, 'prompt-wait', 'sess-prompt')
    const s = ctx.sessions.get('sess-prompt') as FakeSession
    s.pendingInput = ['approval']
    seedRunningCard(ctx.ledger, ctx.sessions, 'turn-blocked', 'sess-blocked')
    const sb = ctx.sessions.get('sess-blocked') as FakeSession
    sb.running = false
    sb.history = turnEndHistory('partial before block', 'blocked')

    // When the Host reconciles sessions
    await poll(ctx.service)

    // Then prompt-waiting card keeps its open execution in running with needsYou and no queue wake
    const waiting = ctx.ledger.getTask('prompt-wait') as TaskRecord
    expect(waiting.status).toBe('running')
    expect(waiting.needsYou).toBe(true)
    expect(hasOpenExecution(waiting)).toBe(true)
    expect(ctx.gw.resumeCalls).not.toContain('sess-prompt')

    // And the blocked-turn card also stays in doing (running) with needsYou rather than failed/done/todo
    const blocked = ctx.ledger.getTask('turn-blocked') as TaskRecord
    expect(blocked.status).toBe('running')
    expect(blocked.needsYou).toBe(true)
    expect(blocked.status).not.toBe('failed')
    expect(blocked.status).not.toBe('done')
    expect(blocked.status).not.toBe('todo')
    expect(hasOpenExecution(blocked)).toBe(false)

    // When the user answers the prompt (pendingInput cleared) and session runs then stops
    s.pendingInput = []
    s.running = true
    await poll(ctx.service)
    expect(ctx.ledger.getTask('prompt-wait')?.needsYou).toBeUndefined()
    ctx.service.dispose()
  })

  it('operator parallel auto-run fills free slots from top todo and stays off by default', async () => {
    // Given three todo cards and parallel auto-run at its default 0
    const ctx = setup()
    for (const id of ['first', 'second', 'third']) {
      ctx.ledger.applyRequest('c-' + id, {
        kind: 'create', id, input: { title: id, description: '', prompt: 'run ' + id, workspaceId: 'workspace-fixture' },
      })
    }
    ctx.service.autoFillParallel()

    // Then default off starts nothing
    expect(ctx.ledger.allTasks().every(task => task.status === 'todo' && task.executions.length === 0)).toBe(true)

    // When parallel is set to 2 by a person
    ctx.service.apply('sp', { kind: 'set-parallel', parallel: 2 })
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve()

    // Then exactly the top two todo cards started and parallel is published in snapshot
    const runningIds = ctx.ledger.allTasks().filter(task => task.status === 'running').map(task => task.id).sort()
    expect(runningIds).toEqual(['first', 'second'])
    expect(ctx.ledger.getTask('third')?.executions).toHaveLength(0)
    expect(ctx.service.snapshot().parallel).toBe(2)

    // When one running card fails to start another later via setTaskError on todo and parallel grows to 3
    ctx.ledger.setTaskError('third', 'previous auto-run start failure')
    ctx.service.apply('sp2', { kind: 'set-parallel', parallel: 3 })
    ctx.service.autoFillParallel()
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve()

    // Then error card is skipped while free slot check respects all doing occupants
    expect(ctx.ledger.getTask('third')?.status).toBe('todo')
    expect(ctx.ledger.getTask('third')?.executions).toHaveLength(0)

    // When a human edits the errored card, its start error clears
    ctx.service.apply('edit-third', { kind: 'update', taskId: 'third', patch: { title: 'Third renamed' } })
    expect(ctx.ledger.getTask('third')?.error).toBeUndefined()
    ctx.service.dispose()
  })

  it('operator parallel auto-runs a top-up when a doing card leaves for done after the 4s hold', async () => {
    // Given parallel 2 with two running cards and one queued todo card
    const ctx = setup()
    ctx.ledger.applyRequest('sp', { kind: 'set-parallel', parallel: 2 })
    seedRunningCard(ctx.ledger, ctx.sessions, 'run1', 'sess-r1')
    seedRunningCard(ctx.ledger, ctx.sessions, 'run2', 'sess-r2')
    ctx.ledger.applyRequest('c-todo', {
      kind: 'create', id: 'queued', input: { title: 'queued', description: '', prompt: 'do queued', workspaceId: 'workspace-fixture' },
    })
    ctx.service.autoFillParallel()
    expect(ctx.ledger.getTask('queued')?.status).toBe('todo')

    // When run1 stops and holds still for 4 seconds
    ctx.sessions.get('sess-r1')!.running = false
    ctx.sessions.get('sess-r1')!.history = turnEndHistory('run1 done words')
    await poll(ctx.service)
    expect(ctx.ledger.getTask('queued')?.status).toBe('todo')
    ctx.advance(BOARD_REVIEW_HOLD_MS)
    await poll(ctx.service)
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve()

    // Then run1 moved to done with lastReply and the freed doing slot started queued
    const r1 = ctx.ledger.getTask('run1') as TaskRecord
    expect(r1.status).toBe('done')
    expect(r1.lastReply).toBe('run1 done words')
    expect(ctx.ledger.getTask('queued')?.status).toBe('running')
    ctx.service.dispose()
  })

  it('operator gather collects only unclaimed sessions deterministically and follows them afterwards', async () => {
    // Given free sessions plus a held session, a blank session, and a subagent child session
    const ctx = setup()
    ctx.sessions.set('s-free-work', makeSession('s-free-work', { running: true, title: 'API work' }))
    ctx.sessions.set('s-blocked', makeSession('s-blocked', { running: false, pendingInput: ['question'], title: 'Waiting chat' }))
    ctx.sessions.set('s-free-idle', makeSession('s-free-idle', { running: false, title: 'Idle chat', history: turnEndHistory('idle reply') }))
    ctx.sessions.set('s-held', makeSession('s-held', { running: true }))
    ctx.sessions.set('s-blank', makeSession('s-blank', { running: false, blank: true }))
    ctx.sessions.set('s-child', makeSession('s-child', { running: true, parentSessionId: 's-root' }))
    ctx.ledger.applyRequest('c-held', { kind: 'create', id: 'held-card', input: { title: 'held', description: '', prompt: '', workspaceId: 'workspace-fixture' } })
    ctx.ledger.saveTaskRecord({ ...ctx.ledger.getTask('held-card')!, trackedSessionId: 's-held' })

    // When gathering twice in a row
    const first = await ctx.service.gatherSessions()
    const second = await ctx.service.gatherSessions()

    // Then exactly the three unclaimed sessions became cards once in sessionId order
    expect(first.added).toBe(3)
    expect(second.added).toBe(0)
    expect(second.taskIds).toEqual([])
    const gathered = ctx.ledger.allTasks().filter(task => task.tracked === true)
    expect(gathered.map(task => task.trackedSessionId)).toEqual(['s-blocked', 's-free-idle', 's-free-work'])
    const blocked = gathered.find(task => task.trackedSessionId === 's-blocked') as TaskRecord
    const idle = gathered.find(task => task.trackedSessionId === 's-free-idle') as TaskRecord
    const work = gathered.find(task => task.trackedSessionId === 's-free-work') as TaskRecord
    expect(blocked.status).toBe('running')
    expect(blocked.needsYou).toBe(true)
    expect(idle.status).toBe('done')
    expect(idle.lastReply).toBe('idle reply')
    expect(work.status).toBe('running')
    expect(gathered.every(task => task.executions.length === 0)).toBe(true)

    // When the idle chat starts working again and later stops for 4s
    const idleSess = ctx.sessions.get('s-free-idle') as FakeSession
    idleSess.running = true
    await poll(ctx.service)
    expect(ctx.ledger.getTask(idle.id)?.status).toBe('running')
    idleSess.running = false
    idleSess.history = turnEndHistory('stopped again')
    await poll(ctx.service)
    ctx.advance(BOARD_REVIEW_HOLD_MS)
    await ctx.service.flushReviewHold(idle.id)

    // Then Host followed it back to doing and then into done with its new reply and kept tracking
    expect(ctx.ledger.getTask(idle.id)?.status).toBe('done')
    expect(ctx.ledger.getTask(idle.id)?.lastReply).toBe('stopped again')
    expect(ctx.ledger.getTask(idle.id)?.tracked).toBe(true)
    expect(ctx.ledger.getTask(idle.id)?.trackedSessionId).toBe('s-free-idle')
    ctx.service.dispose()
  })

  it('operator host shared sync keeps runtime fields local and never writes a conflicted file', () => {
    // Given a project dir and a Host service sharing its cards
    const projectDir = tempDir('dsh-shared-project-')
    const ctx = setup({ sharedBoardProjectDir: projectDir })
    ctx.ledger.applyRequest('sp', { kind: 'set-parallel', parallel: 4 })
    ctx.ledger.applyRequest('c1', {
      kind: 'create', id: 'c1', input: { title: 'Shared card title', description: 'body', prompt: 'prompt', workspaceId: 'workspace-fixture' },
    })
    ctx.ledger.saveTaskRecord({ ...ctx.ledger.getTask('c1')!, lastReply: 'LOCAL REPLY SECRET', needsYou: true })

    // When syncing to the shared file
    ctx.service.syncSharedBoard()
    const file = sharedBoardFilePath(projectDir)
    const text = readFileSync(file, 'utf8')

    // Then shared card fields are present and local fields and parallel never appear
    expect(text).toContain('Shared card title')
    expect(text).not.toContain('LOCAL REPLY SECRET')
    expect(text).not.toContain('workspaceId')
    expect(text).not.toContain('parallel')
    expect(ctx.ledger.parallel).toBe(4)
    expect(ctx.ledger.getTask('c1')?.lastReply).toBe('LOCAL REPLY SECRET')

    // When git writes a conflict file and local cards change
    writeExternalConflict(file)
    const conflictBytes = readFileSync(file, 'utf8')
    ctx.service.syncSharedBoard()
    ctx.service.apply('local-edit', { kind: 'update', taskId: 'c1', patch: { title: 'Local edit during conflict' } })
    ctx.service.syncSharedBoard()

    // Then the conflicted file was never written or merged
    expect(readFileSync(file, 'utf8')).toBe(conflictBytes)
    expect(ctx.ledger.getTask('c1')?.title).toBe('Local edit during conflict')
    expect(existsSync(file)).toBe(true)
    ctx.service.dispose()
  })

  it('operator applying legacy move statuses through HostService maps aliases and replays aliases idempotently', () => {
    // Given two cards on a live Host service, one in todo and one in done
    const ctx = setup()
    ctx.ledger.applyRequest('c-a', { kind: 'create', id: 'svc-a', input: { title: 'A', description: '', prompt: '' } })
    ctx.ledger.applyRequest('c-b', { kind: 'create', id: 'svc-b', input: { title: 'B', description: '', prompt: '' } })
    ctx.service.apply('mv-b-done', { kind: 'move', taskId: 'svc-b', status: 'done' })

    // When raw move actions carrying backlog and review bypass protocol parsing
    ctx.service.apply('s-r1', { kind: 'move', taskId: 'svc-a', status: 'review' as never })
    ctx.service.apply('s-b1', { kind: 'move', taskId: 'svc-b', status: 'backlog' as never })

    // Then cards land in done and todo
    expect(ctx.ledger.getTask('svc-a')?.status).toBe('done')
    expect(ctx.ledger.getTask('svc-b')?.status).toBe('todo')

    // When a same-target legacy alias repeats and then a standard same-column move runs
    const revBefore = ctx.ledger.state().revision
    ctx.service.apply('s-b2', { kind: 'move', taskId: 'svc-b', status: 'backlog' as never })

    // Then the legacy alias is idempotent without revision change and the standard same-column move refuses
    expect(ctx.ledger.state().revision).toBe(revBefore)
    expect(() => ctx.service.apply('s-same', { kind: 'move', taskId: 'svc-b', status: 'todo' })).toThrow(/invalid manual status/)
    ctx.service.dispose()
  })

  it('operator gather with parallel auto-run lands idle sessions in done and never auto-starts them', async () => {
    // Given parallel 2 enabled with free slots and two idle unclaimed sessions with last replies
    const ctx = setup()
    ctx.ledger.applyRequest('sp', { kind: 'set-parallel', parallel: 2 })
    ctx.sessions.set('s-idle-a', makeSession('s-idle-a', { running: false, title: 'Idle A', history: turnEndHistory('idle reply a') }))
    ctx.sessions.set('s-idle-b', makeSession('s-idle-b', { running: false, title: 'Idle B', history: turnEndHistory('idle reply b') }))

    // When gathering sessions and letting autoFillParallel and session polling run repeatedly
    const gathered = await ctx.service.gatherSessions()
    ctx.service.autoFillParallel()
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve()
    await poll(ctx.service)

    // Then idle sessions sit in done with lastReply and tracked ids, are not top-up candidates, and never started
    expect(gathered.added).toBe(2)
    const cards = ctx.ledger.allTasks()
    expect(cards).toHaveLength(2)
    expect(cards.map(task => task.status)).toEqual(['done', 'done'])
    expect(cards.map(task => task.lastReply).sort()).toEqual(['idle reply a', 'idle reply b'])
    expect(cards.every(task => task.executions.length === 0 && task.tracked === true && task.trackedSessionId !== undefined)).toBe(true)
    expect(planParallelTopUp(cards, 2)).toEqual([])
    expect(ctx.gw.prompts).toEqual([])
    ctx.service.dispose()
  })

  it('operator flushing after 4s clips lastReply and clears needsYou while failed, manual settle and plain settle keep rules', async () => {
    // Given three running cards whose sessions stop (long reply, failed turn, still running) plus a plain-settled one
    const ctx = setup()
    seedRunningCard(ctx.ledger, ctx.sessions, 'long', 'sess-long')
    seedRunningCard(ctx.ledger, ctx.sessions, 'fail', 'sess-fail')
    seedRunningCard(ctx.ledger, ctx.sessions, 'manual', 'sess-manual')
    seedRunningCard(ctx.ledger, ctx.sessions, 'drain', 'sess-drain')
    const sLong = ctx.sessions.get('sess-long') as FakeSession
    sLong.running = false
    sLong.history = turnEndHistory('x'.repeat(1600))
    const sFail = ctx.sessions.get('sess-fail') as FakeSession
    sFail.running = false
    sFail.history = turnEndHistory('failed partial', 'error')

    // When the board polls, arms the 4s hold on the non-failed stop and marks needsYou before flush
    await poll(ctx.service)
    ctx.ledger.setTaskNeedsYou('long', true)
    const duringLong = ctx.ledger.getTask('long') as TaskRecord
    const duringFail = ctx.ledger.getTask('fail') as TaskRecord

    // Then non-failed stop closes its execution yet stays in running, while failed goes straight to failed
    expect(duringLong.status).toBe('running')
    expect(duringLong.executions.at(-1)?.result).toBe('succeeded')
    expect(typeof duringLong.executions.at(-1)?.endedAt).toBe('number')
    expect(duringLong.lastReply).toBeUndefined()
    expect(duringFail.status).toBe('failed')
    expect(ctx.timers.delays).toContain(BOARD_REVIEW_HOLD_MS)

    // When 4s elapse and holds flush, then manual settle closes the stuck card and plain settle closes another
    ctx.advance(BOARD_REVIEW_HOLD_MS)
    await ctx.service.flushReviewHold('long')
    ctx.service.apply('settle-m', { kind: 'settle', taskId: 'manual' })
    const drainExec = ctx.ledger.getTask('drain')?.executions.at(-1)
    if (drainExec === undefined) throw new Error('expected drain execution')
    ctx.ledger.settle('drain', drainExec.id, 'succeeded')

    // Then flush writes done with 1500-char clipped reply and cleared needsYou; manual settle goes to todo; plain settle goes to done
    const afterLong = ctx.ledger.getTask('long') as TaskRecord
    expect(afterLong.status).toBe('done')
    expect(afterLong.lastReply).toBe('x'.repeat(1500))
    expect(afterLong.lastReply?.length).toBe(1500)
    expect(afterLong.needsYou).toBeUndefined()
    expect(ctx.ledger.getTask('manual')?.status).toBe('todo')
    expect(ctx.ledger.getTask('manual')?.executions.at(-1)?.result).toBe('cancelled')
    expect(ctx.ledger.getTask('drain')?.status).toBe('done')
    ctx.service.dispose()
  })
})

function writeExternalConflict(file: string): void {
  writeFileSync(file, '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> theirs\n', 'utf8')
  const d = new Date(Date.now() + 60_000)
  utimesSync(file, d, d)
}
