import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { isAgentsError } from '../src/core/errors.ts'
import { UnifiedAskError } from '../src/core/ask.ts'
import { gateFormationStartBody, gateFormationStepBody, type FormationStartInput } from '../src/core/formation-record.ts'
import { LeadReportMonitor, type LeadTimers } from '../src/host/lead-monitor.ts'
import { FormationService, type FormationUsageFace } from '../src/host/formation-service.ts'
import { FORMATION_STORE_FILE } from '../src/host/formation-store.ts'
import { createHostSessionMessenger } from '../src/host/host-messaging.ts'

const noopTimers: LeadTimers = { timeout: () => () => undefined }

function makeFakeAgent(sessionId: string, initialStatus: 'idle' | 'running' = 'idle') {
  const sent: Array<{ target: string; wakeup: boolean; text: string }> = []
  const wakes = { count: 0 }
  let status: 'idle' | 'running' = initialStatus
  const inbox = { nextTurn: [] as UserMessage[], replace: () => true }
  const agent = {
    id: sessionId,
    get status() { return status },
    inbox,
    session: { header: { id: sessionId } },
    send(message: UserMessage, target: 'next-turn' | 'next-step', wakeup: boolean) {
      const text = message.content.map(block => (block.type === 'text' ? block.text : '')).join('')
      sent.push({ target, wakeup, text })
      if (target === 'next-turn') inbox.nextTurn.push(message)
      if (wakeup && status === 'idle') wakes.count += 1
    },
    followup() {},
  } as unknown as Agent
  return {
    agent,
    sent,
    wakes,
    setStatus(next: 'idle' | 'running') { status = next },
    texts() { return sent.map(item => item.text).join('\n---\n') },
  }
}

class FakeUsageFeed implements FormationUsageFace {
  totals: { costCny: number; tokens: number; calls: number } | undefined = { costCny: 1, tokens: 100, calls: 1 }
  readonly listeners = new Set<() => void>()
  spendSince(_sinceMs: number) { return this.totals }
  onSpend(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  emit(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

let root = ''
let ws = ''
let storeDir = ''
let seq = 0

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-agents-formation-host-'))
  ws = join(root, 'workspace')
  storeDir = join(root, 'agents-home')
  mkdirSync(ws, { recursive: true })
  seq = 0
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function nodeScript(name: string): string {
  return '"' + process.execPath + '" "' + name + '"'
}

function makeHarness(overrides: { usage?: FormationUsageFace } = {}) {
  const agentsMap = new Map<string, ReturnType<typeof makeFakeAgent>>()
  const lead = makeFakeAgent('lead-session-1', 'idle')
  agentsMap.set('lead-session-1', lead)
  const openedAsks: Array<{ askId: string; answer: Promise<unknown> }> = []
  const monitor = new LeadReportMonitor({
    agents: () => ({ get: (id: string) => agentsMap.get(id)?.agent }),
    timers: noopTimers,
    now: () => 1_700_000_000_000 + seq * 10,
  })
  const service = new FormationService({
    dir: storeDir,
    now: () => 1_700_000_000_000 + (++seq) * 10,
    idFactory: () => 'op-fixed-' + String(++seq),
    asks: {
      openAsk: (input) => {
        const opened = monitor.openAsk(input)
        openedAsks.push({ askId: opened.ask.askId, answer: opened.answer })
        return opened
      },
      closeAsk: (askId, reason) => monitor.closeAsk(askId, reason),
    },
    ...(overrides.usage === undefined ? {} : { usage: () => overrides.usage }),
    messenger: createHostSessionMessenger({
      agents: () => ({ get: id => agentsMap.get(id)?.agent }),
    }),
    resolveWorkspaceRoot: input => input.cwd ?? ws,
  })
  return {
    service,
    monitor,
    lead,
    openedAsks,
    startInput(overrides: Record<string, unknown> = {}): FormationStartInput {
      const base = gateFormationStartBody({
        formation: 'cover',
        task: 'Implement feature X',
        candidates: [
          { target: 'claude-member', name: 'Claude Eng', harness: 'claude', adapter: 'claude' },
          { target: 'dsh-member', name: 'DSH Rev', preset: 'standard', model: 'deepseek/deepseek-chat' },
          { target: 'codex-member', name: 'Codex Helper', harness: 'codex', adapter: 'codex' },
        ],
        confirmBriefing: true,
        ...overrides,
      })
      if (!('value' in base)) throw new Error(base.reason)
      return base.value
    },
    answer(askId: string, selected: string[], custom?: string) {
      const ask = monitor.listAsks().find(item => item.askId === askId)
      if (ask === undefined) throw new Error('ask not open: ' + askId)
      monitor.answerAsk({
        askId,
        version: ask.version,
        answers: [{ id: ask.questions[0]?.id ?? 'q1', selected, ...(custom === undefined ? {} : { custom }) }],
      })
    },
    dispose() {
      service.dispose()
      monitor.dispose()
    },
  }
}

describe('briefing human confirmation gate', () => {
  it('user confirmation through Unified Ask unlocks battle and wakes the Lead via Host message only', async () => {
    // Given a formation planned with default confirmBriefing, When engineer dispatch is tried before and after human ask answer, Then only after answer it succeeds and Lead receives a Host message.
    const live = makeHarness()
    try {
      const started = live.service.start(live.startInput(), { leadSessionId: 'lead-session-1' })
      expect(started.operation.phase).toBe('briefing')
      expect(typeof started.askId).toBe('string')
      expect(live.monitor.listAsks().map(ask => ask.askId)).toContain(started.askId)
      expect(live.lead.sent).toHaveLength(0)

      let errCode = ''
      try {
        live.service.step({ operationId: started.operation.id, action: 'start', slotKeys: ['engineer-1'] })
      } catch (error) {
        errCode = isAgentsError(error) ? error.code : 'other'
      }
      expect(errCode).toBe('formation-gate')

      expect(() => live.monitor.answerAsk({
        askId: started.askId,
        version: 99,
        answers: [{ id: 'briefing', selected: ['Go'] }],
      })).toThrow(UnifiedAskError)
      expect(live.service.getView(started.operation.id).phase).toBe('briefing')

      live.lead.setStatus('idle')
      const beforeWakes = live.lead.wakes.count
      live.answer(started.askId as string, ['Go'], 'keep diffs small')
      await live.service.whenIdle()

      const after = live.service.getView(started.operation.id)
      expect(after.phase).toBe('battle')
      expect(after.briefingConfirmedAt).toBeTypeOf('number')
      expect(live.lead.texts()).toContain('<squad-formation id="' + started.operation.id + '">')
      expect(live.lead.texts()).toContain('confirmed the formation briefing')
      expect(live.lead.texts()).toContain('keep diffs small')
      expect(live.lead.sent.every(item => item.target === 'next-turn')).toBe(true)
      expect(live.lead.sent.at(-1)?.wakeup).toBe(true)
      expect(live.lead.wakes.count).toBe(beforeWakes + 1)

      const claimed = live.service.step({ operationId: started.operation.id, action: 'start', slotKeys: ['engineer-1'] })
      expect(claimed.claimed?.[0]?.target).toBe('claude-member')
      expect(claimed.claimed?.[0]?.prompt).toContain('What I ran')
    } finally {
      live.dispose()
    }
  })

  it('user declining briefing closes operation without starting engineers', async () => {
    // Given a briefing waiting on the user, When user selects End operation, Then operation becomes ended and Lead is notified by Host message.
    const live = makeHarness()
    try {
      const started = live.service.start(live.startInput(), { leadSessionId: 'lead-session-1' })
      live.answer(started.askId as string, ['End operation'])
      await live.service.whenIdle()
      expect(live.service.getView(started.operation.id).phase).toBe('ended')
      expect(live.lead.texts()).toContain('declined the formation briefing')
      expect(() => live.service.step({ operationId: started.operation.id, action: 'start', slotKeys: ['engineer-1'] })).toThrow()
    } finally {
      live.dispose()
    }
  })

  it('operator ending a briefing operation withdraws its pending briefing Ask and settles its waiter without changing ended', async () => {
    // Given a briefing-phase operation whose briefing Unified Ask is still unanswered on the real monitor
    const live = makeHarness()
    try {
      const started = live.service.start(live.startInput(), { leadSessionId: 'lead-session-1' })
      expect(started.operation.phase).toBe('briefing')
      const askId = started.askId as string
      expect(live.monitor.listAsks().map(ask => ask.askId)).toEqual([askId])
      const opened = live.openedAsks.find(item => item.askId === askId)
      if (opened === undefined) throw new Error('missing tracked briefing ask')
      const askOutcome = opened.answer.then(
        () => 'resolved',
        (error: unknown) => error,
      )

      // When the operator ends the operation before any answer arrives and whenIdle drains all microtasks
      const ended = live.service.step({ operationId: started.operation.id, action: 'end' })
      await live.service.whenIdle()
      const outcome = await askOutcome

      // Then the waiter promise rejects with ask-not-pending and the late rejection handler leaves the operation ended
      expect(ended.operation.phase).toBe('ended')
      expect(outcome).toBeInstanceOf(UnifiedAskError)
      expect((outcome as UnifiedAskError).code).toBe('ask-not-pending')
      const view = live.service.getView(started.operation.id)
      expect(view.phase).toBe('ended')
      expect(view.briefingAskId).toBeUndefined()
      expect(live.monitor.listAsks()).toHaveLength(0)
    } finally {
      live.dispose()
    }
  })
})

describe('real test objectives debrief gate and lessons', () => {
  it('operator debrief passes only on all-green real test runs and stores failure lessons carried into later briefings', async () => {
    // Given a real Node script objective reading marker.txt, When debrief runs red then after fixing marker goes green, Then only real green wins and failures leave lessons for next ops.
    writeFileSync(join(ws, 'check.mjs'), "import { readFileSync } from 'node:fs'; const v = readFileSync('marker.txt', 'utf8'); if (v !== 'ok') { console.error('EXPECTED ok SAW ' + v); process.exit(4) }\n")
    writeFileSync(join(ws, 'marker.txt'), 'bad', 'utf8')

    const live = makeHarness()
    try {
      const start = live.startInput({ confirmBriefing: false, objectives: [{ command: nodeScript('check.mjs') }] })
      const started = live.service.start(start, { leadSessionId: 'lead-session-1' })
      expect(started.operation.phase).toBe('battle')
      expect(started.operation.plan.reviewerHeterogeneous).toBe(true)

      const first = await live.service.debrief({ operationId: started.operation.id, signoff: true })
      expect(first.won).toBe(false)
      expect(first.operation.phase).toBe('battle')
      expect(first.runs[0]?.exitCode).toBe(4)
      expect(first.text).toContain('stays active')
      expect(first.lessonsAdded.join(' ')).toContain('EXPECTED ok SAW bad')
      expect(first.operation.lessons.length).toBeGreaterThanOrEqual(1)

      const secondOp = live.service.start(live.startInput({
        squadId: 'squad-shared',
        confirmBriefing: false,
        objectives: [{ command: nodeScript('check.mjs') }],
      }))
      writeFileSync(join(ws, 'marker.txt'), 'ok', 'utf8')
      const secondDebrief = await live.service.debrief({ operationId: secondOp.operation.id })
      expect(secondDebrief.won).toBe(true)
      expect(secondDebrief.operation.phase).toBe('won')

      const persisted = JSON.parse(readFileSync(join(storeDir, FORMATION_STORE_FILE), 'utf8')) as { operations: Array<{ id: string; phase: string; lessons: unknown[] }> }
      expect(persisted.operations.some(item => item.id === started.operation.id && item.lessons.length > 0)).toBe(true)
      expect(existsSync(join(storeDir, 'formation-operations.json'))).toBe(true)
    } finally {
      live.dispose()
    }
  })

  it('member squad lessons from a failed debrief carry into the next operation briefing for the same squad', async () => {
    // Given a squad operation whose objectives fail and leave lessons, When a new operation for the same squadId starts, Then its briefing carries the lesson text.
    writeFileSync(join(ws, 'always-fail.mjs'), "process.stderr.write('LESSON_SENTINEL_MISSING_ASSERTION'); process.exit(2)\n")
    const live = makeHarness()
    try {
      const first = live.service.start(live.startInput({
        squadId: 'squad-lessons',
        confirmBriefing: false,
        objectives: [{ command: nodeScript('always-fail.mjs') }],
      }))
      await live.service.debrief({ operationId: first.operation.id })

      const next = live.service.start(live.startInput({
        squadId: 'squad-lessons',
        confirmBriefing: false,
      }))
      expect(next.briefing).toContain('LESSON_SENTINEL_MISSING_ASSERTION')
      expect(next.briefing).toContain('lesson:')
    } finally {
      live.dispose()
    }
  })

  it('operator zero-objective operation requires reviewer signoff and refuses debrief during briefing', async () => {
    // Given a briefing-phase operation with no objectives, When debrief is attempted, Then briefing gate refuses; after waiving briefing, only signoff wins.
    const live = makeHarness()
    try {
      const briefOp = live.service.start(live.startInput({ objectives: [] }))
      let code = ''
      try {
        await live.service.debrief({ operationId: briefOp.operation.id, signoff: true })
      } catch (error) {
        code = isAgentsError(error) ? error.code : 'other'
      }
      expect(code).toBe('formation-gate')

      const zeroObj = live.service.start(live.startInput({ objectives: [], confirmBriefing: false }))
      const noSign = await live.service.debrief({ operationId: zeroObj.operation.id })
      expect(noSign.won).toBe(false)
      const withSign = await live.service.debrief({ operationId: zeroObj.operation.id, signoff: true })
      expect(withSign.won).toBe(true)
      expect(withSign.operation.phase).toBe('won')
    } finally {
      live.dispose()
    }
  })
})

describe('budget integration with dsh-usage face', () => {
  it('user budget exceed from spend feed pauses operation, asks via Unified Ask and resumes on Host message after raise', async () => {
    // Given budgetCny 10 and spend feed crossing 10 CNY, When feed emits, Then operation pauses and claims refuse; after user answers Raise budget the squad resumes and Lead is messaged.
    const feed = new FakeUsageFeed()
    feed.totals = { costCny: 2, tokens: 200, calls: 1 }
    const live = makeHarness({ usage: feed })
    try {
      const started = live.service.start(live.startInput({ confirmBriefing: false, budgetCny: 10 }), { leadSessionId: 'lead-session-1' })
      expect(started.operation.paused).toBe(false)

      feed.totals = { costCny: 15.5, tokens: 1500, calls: 5 }
      feed.emit()

      const paused = live.service.getView(started.operation.id)
      expect(paused.paused).toBe(true)
      expect(paused.pauseReason).toBe('budget')
      expect(paused.budgetSpentCny).toBe(15.5)
      expect(paused.budgetAskId).toBeTypeOf('string')

      const budgetAsk = live.monitor.listAsks().find(ask => ask.askId === paused.budgetAskId)
      expect(budgetAsk?.code).toBe('formation-budget')
      expect(budgetAsk?.questions[0]?.options.map(option => option.label)).toEqual(['Raise budget', 'End operation'])

      for (const action of ['start', 'resume'] as const) {
        let code = ''
        try {
          live.service.step(action === 'start'
            ? { operationId: paused.id, action, slotKeys: ['engineer-1'] }
            : { operationId: paused.id, action })
        } catch (error) {
          code = isAgentsError(error) ? error.code : 'other'
        }
        expect(code).toBe('formation-paused')
      }

      await live.service.whenIdle()
      expect(live.lead.texts()).toContain('paused and the user is being asked via Unified Ask')
      const beforeAnswerMessages = live.lead.sent.length

      live.answer(paused.budgetAskId as string, ['Raise budget'])
      await live.service.whenIdle()

      const resumed = live.service.getView(paused.id)
      expect(resumed.paused).toBe(false)
      expect(resumed.pauseReason).toBeUndefined()
      expect(resumed.budgetCny).toBe(31)
      expect(resumed.budgetRaiseCount).toBe(1)
      expect(live.lead.sent.length).toBeGreaterThan(beforeAnswerMessages)
      expect(live.lead.texts()).toContain('raised the budget')
      expect(live.service.step({ operationId: paused.id, action: 'start', slotKeys: ['engineer-1'] }).claimed).toHaveLength(1)
    } finally {
      live.dispose()
    }
  })

  it('user custom numeric budget raise and End operation paths work via Unified Ask', async () => {
    // Given two over-budget operations, When user types 100 in custom and later selects End operation, Then first unpauses at CNY 100 and second closes as ended.
    const feed = new FakeUsageFeed()
    const live = makeHarness({ usage: feed })
    try {
      const op1 = live.service.start(live.startInput({ confirmBriefing: false, budgetCny: 10 }), { leadSessionId: 'lead-session-1' })
      feed.totals = { costCny: 30, tokens: 300, calls: 2 }
      feed.emit()
      const view1 = live.service.getView(op1.operation.id)
      live.answer(view1.budgetAskId as string, [], 'raise to 100')
      await live.service.whenIdle()
      const raised = live.service.getView(op1.operation.id)
      expect(raised.budgetCny).toBe(100)
      expect(raised.paused).toBe(false)

      const op2 = live.service.start(live.startInput({ confirmBriefing: false, budgetCny: 20 }), { leadSessionId: 'lead-session-1' })
      const view2 = live.service.getView(op2.operation.id)
      live.answer(view2.budgetAskId as string, ['End operation'])
      await live.service.whenIdle()
      const ended = live.service.getView(op2.operation.id)
      expect(ended.phase).toBe('ended')
      expect(live.lead.texts()).toContain('chose to end this operation over budget')
    } finally {
      live.dispose()
    }
  })

  it('operator budget pause re-opens a fresh budget ask after store reload instead of stranding the paused run', async () => {
    // Given a budget-paused operation persisted to disk, When a fresh FormationService reloads after restart cleared the in-memory ask, Then a fresh budget ask opens and Raise budget resumes it.
    const feed = new FakeUsageFeed()
    const live = makeHarness({ usage: feed })
    try {
      const started = live.service.start(live.startInput({ confirmBriefing: false, budgetCny: 10 }), { leadSessionId: 'lead-session-1' })
      feed.totals = { costCny: 20, tokens: 200, calls: 2 }
      feed.emit()
      const pausedId = started.operation.id
      const oldAskId = live.service.getView(pausedId).budgetAskId as string
      expect(oldAskId.length).toBeGreaterThan(0)
      live.monitor.asks.close(oldAskId, 'withdrawn')
      live.service.dispose()

      const restarted = new FormationService({
        dir: storeDir,
        asks: {
          openAsk: input => live.monitor.openAsk(input),
          closeAsk: (askId, reason) => live.monitor.closeAsk(askId, reason),
        },
        usage: () => feed,
        resolveWorkspaceRoot: () => ws,
      })
      try {
        const afterBoot = restarted.getView(pausedId)
        expect(afterBoot.paused).toBe(true)
        expect(typeof afterBoot.budgetAskId).toBe('string')
        expect(afterBoot.budgetAskId).not.toBe(oldAskId)
        const openIds = live.monitor.listAsks().map(ask => ask.askId)
        expect(openIds).toContain(afterBoot.budgetAskId)

        const freshAsk = live.monitor.listAsks().find(ask => ask.askId === afterBoot.budgetAskId)
        live.monitor.answerAsk({
          askId: afterBoot.budgetAskId,
          version: freshAsk?.version ?? 1,
          answers: [{ id: 'budget', selected: ['Raise budget'] }],
        })
        await restarted.whenIdle()
        const resumed = restarted.getView(pausedId)
        expect(resumed.paused).toBe(false)
        expect(resumed.budgetRaiseCount).toBe(1)
      } finally {
        restarted.dispose()
      }
    } finally {
      live.dispose()
    }
  })

  it('operator budget cap fails open and marks budgetUnmeasurable when dsh-usage face is absent', () => {
    // Given no usage face on the service, When an operation with budgetCny starts, Then it is not paused on fake zero and reports budgetUnmeasurable.
    const live = makeHarness()
    try {
      const started = live.service.start(live.startInput({ confirmBriefing: false, budgetCny: 5 }))
      expect(started.operation.budgetUnmeasurable).toBe(true)
      expect(started.operation.paused).toBe(false)
      expect(started.operation.budgetSpentCny).toBeUndefined()
    } finally {
      live.dispose()
    }
  })
})

describe('formation step plays and store integrity', () => {
  it('operator pincer rework only reopens failed area and cover refuses two unchecked steps', () => {
    // Given a pincer and a cover operation in battle, When reporting partial failures, Then pincer reopens only failed slot and cover blocks next engineer before review.
    const live = makeHarness()
    try {
      const pincer = live.service.start(live.startInput({
        formation: 'pincer',
        areas: ['packages/a', 'packages/b'],
        confirmBriefing: false,
      }))
      live.service.step({ operationId: pincer.operation.id, action: 'start', slotKeys: ['engineer-1', 'engineer-2'] })
      const rep = live.service.step({
        operationId: pincer.operation.id,
        action: 'report',
        reports: [{ slotKey: 'engineer-1', ok: true }, { slotKey: 'engineer-2', ok: false, summary: 'tests in b failed' }],
      })
      expect(rep.operation.currentStepIndex).toBe(0)
      expect(rep.operation.lessons.some(l => l.text.includes('tests in b failed'))).toBe(true)
      const retry = live.service.step({ operationId: pincer.operation.id, action: 'next' })
      expect(retry.dispatchable?.map(t => t.slotKey)).toEqual(['engineer-2'])

      const cover = live.service.start(live.startInput({
        formation: 'cover',
        engineerTargets: ['claude-member'],
        confirmBriefing: false,
      }))
      let gateCode = ''
      try {
        live.service.step({ operationId: cover.operation.id, action: 'start', slotKeys: ['engineer-1', 'reviewer'] })
      } catch (error) {
        gateCode = isAgentsError(error) ? error.code : 'other'
      }
      expect(gateCode).toBe('formation-gate')
    } finally {
      live.dispose()
    }
  })

  it('operator race claims carry isolated worktree paths and branches outside the shared checkout', () => {
    // Given a race plan, When slots are claimed, Then every engineer claim names its own sibling worktree path and branch and prompt requires git worktree add.
    const live = makeHarness()
    try {
      const race = live.service.start(live.startInput({ formation: 'race', confirmBriefing: false }))
      const started = live.service.step({ operationId: race.operation.id, action: 'start', slotKeys: ['engineer-1', 'engineer-2', 'engineer-3'] })
      expect(started.claimed).toHaveLength(3)
      const branches = new Set(started.claimed?.map(item => item.worktree?.branch))
      expect(branches.size).toBe(3)
      expect(started.claimed?.every(item => item.worktree !== undefined && item.worktree.path !== ws && item.prompt.includes('git worktree add'))).toBe(true)
      expect(started.claimed?.every(item => /^[a-z][a-z0-9-]{0,31}$/.test(item.suggestedName))).toBe(true)
    } finally {
      live.dispose()
    }
  })

  it('operator corrupt formation store fails closed with ledger-corrupt and never overwrites the file', () => {
    // Given a corrupt formation-operations.json on disk, When FormationService mounts and tries to start or read, Then it refuses with ledger-corrupt and leaves the bytes untouched.
    mkdirSync(storeDir, { recursive: true })
    const file = join(storeDir, FORMATION_STORE_FILE)
    writeFileSync(file, '{corrupt-bytes-do-not-touch', 'utf8')
    const service = new FormationService({ dir: storeDir })
    expect(service.listViews()).toEqual([])
    expect(() => service.getView('anything')).toThrowError(/ledger|malformed|corrupt|unavailable/i)
    try {
      service.start({ ...gateValid(), formation: 'cover' })
      throw new Error('expected start to fail')
    } catch (error) {
      expect(isAgentsError(error) && error.code).toBe('ledger-corrupt')
    }
    expect(readFileSync(file, 'utf8')).toBe('{corrupt-bytes-do-not-touch')
    service.dispose()
  })

  it('operator request body gates reject unknown fields and invalid actions with clear reasons', () => {
    // Given malformed start and step bodies, When gated, Then reasons name the offending fields.
    expect('reason' in gateFormationStartBody({ formation: 'dance', task: 'x' })).toBe(true)
    expect('reason' in gateFormationStepBody({ operationId: 'op', action: 'launch-rocket' })).toBe(true)
    const okStep = gateFormationStepBody({ operationId: 'op', action: 'next' })
    expect('value' in okStep && okStep.value.action).toBe('next')
  })
})

function gateValid(): FormationStartInput {
  return {
    formation: 'cover',
    task: 'Recover',
    objectives: [],
    confirmBriefing: false,
    maxRework: 3,
    timeoutMs: 10_000,
    skills: [],
  }
}
