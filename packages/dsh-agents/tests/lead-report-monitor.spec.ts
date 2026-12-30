import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SubagentRunEndInfo, SubagentRunInfo } from '@deepseek-ai/dsh-subagent'
import { DSH_AGENTS_API_PREFIX } from '../src/protocol.ts'
import { makeAgentsRoutes } from '../src/host/routes.ts'
import { LeadReportMonitor, type LeadTimers } from '../src/host/lead-monitor.ts'
import { UnifiedAskError } from '../src/core/ask.ts'
import { evaluateEvidenceReport } from '../src/core/lead-report.ts'
import { buildEvidenceReworkPrompt, buildLeadDigest, groupLeadThreads } from '../src/core/lead-report.ts'
import type { AgentsHostService } from '../src/host/service.ts'

class ManualTimers implements LeadTimers {
  now = 10_000
  private seq = 0
  private readonly tasks = new Map<number, { at: number; run: () => void }>()
  timeout(callback: () => void, delayMs: number): () => void {
    const id = ++this.seq
    this.tasks.set(id, { at: this.now + delayMs, run: callback })
    return () => { this.tasks.delete(id) }
  }
  advance(ms: number): void {
    this.now += ms
    for (let pass = 0; pass < 20; pass += 1) {
      const due = [...this.tasks.entries()].filter(([, task]) => task.at <= this.now).sort((a, b) => a[1].at - b[1].at)
      if (due.length === 0) return
      for (const [id, task] of due) {
        this.tasks.delete(id)
        task.run()
      }
    }
  }
}

class FakeInbox {
  nextTurn: UserMessage[] = []
  replace(messageId: UserMessage['id'], newMessage: UserMessage): boolean {
    const index = this.nextTurn.findIndex(item => item.id === messageId)
    if (index < 0) return false
    this.nextTurn.splice(index, 1, newMessage)
    return true
  }
}

interface FakeAgentState {
  agent: Agent
  inbox: FakeInbox
  sent: Array<{ target: string; wakeup: boolean; text: string }>
  wakes: { count: number }
  setStatus(status: 'idle' | 'running'): void
}

function makeFakeAgent(sessionId: string, parentSession?: string, initialStatus: 'idle' | 'running' = 'running'): FakeAgentState {
  const inbox = new FakeInbox()
  const sent: Array<{ target: string; wakeup: boolean; text: string }> = []
  const wakes = { count: 0 }
  let status: 'idle' | 'running' = initialStatus
  const agent = {
    get status() { return status },
    inbox,
    session: { header: { ...(parentSession === undefined ? {} : { parentSession }) } },
    send(message: UserMessage, target: 'next-turn' | 'next-step', wakeup: boolean) {
      const text = message.content.map(block => block.type === 'text' ? block.text : '').join('')
      sent.push({ target, wakeup, text })
      if (target === 'next-turn') inbox.nextTurn = [...inbox.nextTurn, message]
      if (wakeup && status === 'idle') wakes.count += 1
    },
    followup() {},
  } as unknown as Agent
  return { agent, inbox, sent, wakes, setStatus(next) { status = next } }
}

function startInfo(runId: string, childId: string, parentId: string): SubagentRunInfo {
  return { runId, parentSessionId: parentId, id: childId, provider: 'spawn', local: true } as unknown as SubagentRunInfo
}

function endInfo(runId: string, childId: string, parentId: string, text: string, stopReason = 'completed'): SubagentRunEndInfo {
  return {
    runId, parentSessionId: parentId, id: childId, provider: 'spawn', local: true, stopReason,
    lastAssistantMessage: [{ type: 'text', text }],
  } as unknown as SubagentRunEndInfo
}

const FULL_REPORT = [
  'What I ran: pnpm --filter pkg test',
  'What it showed: 42 tests passed',
  'What I did not verify: production rollout',
].join('\n')

function makeMonitor(options: {
  labelFor?: (id: string) => string | undefined
  tracksLead?: (id: string) => boolean
} = {}) {
  const timers = new ManualTimers()
  const agents = new Map<string, FakeAgentState>()
  const lead = makeFakeAgent('lead-1')
  agents.set('lead-1', lead)
  const reworks: Array<{ targetId: string; text: string }> = []
  let uuidSeq = 0
  const monitor = new LeadReportMonitor({
    agents: () => ({ get: (id: string) => agents.get(id)?.agent }),
    subagents: () => ({
      sendMessage: async (_sender, targetId, content) => {
        const text = content.map(block => block.type === 'text' ? block.text : '').join('')
        reworks.push({ targetId, text })
        return 'msg-1'
      },
    }),
    timers,
    now: () => timers.now,
    uuid: () => `ask-${String(++uuidSeq)}`,
    labelFor: options.labelFor ?? (id => `thread-${id.slice(-1)}`),
    ...(options.tracksLead === undefined ? {} : { tracksLead: options.tracksLead }),
  })
  return { monitor, timers, agents, lead, reworks }
}

interface RouteReply { status: number; body: Record<string, unknown> }

async function callRoute(routes: ReturnType<typeof makeAgentsRoutes>, path: string, method: string, body?: unknown): Promise<RouteReply> {
  const route = routes.find(entry => entry.path === path)
  if (route === undefined) throw new Error('missing route ' + path)
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method,
    headers: { host: '127.0.0.1:8099', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage
  return await new Promise<RouteReply>((resolve) => {
    const state = { status: 200 }
    const res = {
      writableEnded: false,
      headersSent: false,
      writeHead(code: number) { state.status = code; this.headersSent = true; return this },
      end(raw?: string) {
        this.writableEnded = true
        resolve({ status: state.status, body: raw === undefined || raw === '' ? {} : JSON.parse(raw) as Record<string, unknown> })
      },
    }
    void route.handler(req, res as unknown as ServerResponse)
  })
}

describe('Lead thread reporting and unified Ask', () => {
  it('operator receives one grouped digest that replaces the previous pending summary without interrupting a running Lead turn', () => {
    // Given a running Lead with three child threads in different states
    const { monitor, timers, agents, lead } = makeMonitor()
    monitor.handleSubagentStart(startInfo('r-a', 'child-a', 'lead-1'))
    monitor.handleSubagentStart(startInfo('r-b', 'child-b', 'lead-1'))
    monitor.handleSubagentStart(startInfo('r-c', 'child-c', 'lead-1'))
    void monitor.interceptQuestion({
      agent: { id: 'child-b' },
      questions: [{ id: 'q1', question: 'Approve migration?', options: [{ label: 'Approve' }] }],
    }, async () => ({ answers: [{ id: 'q1', selected: ['Approve'] }] }))
    monitor.handleSubagentEnd(endInfo('r-c', 'child-c', 'lead-1', FULL_REPORT))

    // When the coalescing window elapses while the Lead is still mid-turn
    timers.advance(8_000)

    // Then one next-turn digest arrives grouped Needs you / Completed / Running and never wakes or steers the turn
    expect(lead.inbox.nextTurn).toHaveLength(1)
    expect(lead.sent).toHaveLength(1)
    expect(lead.sent[0]?.target).toBe('next-turn')
    expect(lead.sent[0]?.wakeup).toBe(false)
    expect(lead.wakes.count).toBe(0)
    const text = lead.sent[0]?.text ?? ''
    const needsIdx = text.indexOf('Needs you (需要你)')
    const doneIdx = text.indexOf('Completed (已完成)')
    const runIdx = text.indexOf('Running (运行中)')
    expect(needsIdx >= 0 && needsIdx < doneIdx && doneIdx < runIdx).toBe(true)
    expect(text).toContain('thread-b')
    expect(text).toContain('Approve migration?')
    expect(text).toContain('thread-c')
    expect(text).toContain('42 tests passed')
    expect(text).toContain('thread-a')

    // And a later status change before the Lead drains its queue replaces that same pending message in place
    const childD = makeFakeAgent('child-d', 'lead-1')
    agents.set('child-d', childD)
    monitor.handleSubagentStart(startInfo('r-d', 'child-d', 'lead-1'))
    monitor.handleSubagentEnd(endInfo('r-d', 'child-d', 'lead-1', 'What I ran: pnpm build\nWhat it showed: built ok\nWhat I did not verify: none'))
    timers.advance(8_000)
    expect(lead.inbox.nextTurn).toHaveLength(1)
    expect(lead.sent).toHaveLength(1)
    expect(lead.wakes.count).toBe(0)
  })

  it('operator wakes an idle Lead once for a new digest and never duplicates unchanged digests', () => {
    // Given an idle Lead and a completed thread with full evidence
    const { monitor, timers, lead } = makeMonitor()
    lead.setStatus('idle')
    monitor.handleSubagentStart(startInfo('r-1', 'child-1', 'lead-1'))
    monitor.handleSubagentEnd(endInfo('r-1', 'child-1', 'lead-1', FULL_REPORT))

    // When the batch timer fires and a duplicate flush is forced
    timers.advance(8_000)
    monitor.flush('lead-1')

    // Then the digest is queued once and the idle driver is woken once
    expect(lead.sent).toHaveLength(1)
    expect(lead.sent[0]?.wakeup).toBe(true)
    expect(lead.wakes.count).toBe(1)
    expect(lead.inbox.nextTurn).toHaveLength(1)
  })

  it('operator ignores subagent reports until the root Lead enables Team mode', () => {
    // Given a root Lead whose Team mode is off and a completed child with no evidence sections
    let tracked = false
    const { monitor, timers, lead, reworks } = makeMonitor({ tracksLead: () => tracked })
    monitor.handleSubagentStart(startInfo('r-1', 'child-1', 'lead-1'))
    monitor.handleSubagentEnd(endInfo('r-1', 'child-1', 'lead-1', 'Done without the report sections.'))

    // When the digest window elapses, Then the host neither sends evidence rework nor queues a Lead digest
    timers.advance(8_000)
    expect(reworks).toHaveLength(0)
    expect(lead.sent).toHaveLength(0)
    expect(monitor.groupsFor('lead-1')).toEqual({ needsYou: [], completed: [], running: [] })

    // When the same root enables Team mode, a new child is tracked and receives the normal report protocol
    tracked = true
    monitor.handleSubagentStart(startInfo('r-2', 'child-2', 'lead-1'))
    monitor.handleSubagentEnd(endInfo('r-2', 'child-2', 'lead-1', 'Done without the report sections.'))
    expect(reworks.map(item => item.targetId)).toEqual(['child-2'])
    timers.advance(8_000)
    expect(lead.sent).toHaveLength(1)
  })

  it('operator sees an evidence-free report rejected and sent back to the child thread until evidence is supplied', () => {
    // Given a child whose first closing report names no checks or evidence
    const { monitor, reworks, agents } = makeMonitor()
    agents.set('child-1', makeFakeAgent('child-1', 'lead-1'))
    monitor.handleSubagentStart(startInfo('r-1', 'child-1', 'lead-1'))
    monitor.handleSubagentEnd(endInfo('r-1', 'child-1', 'lead-1', 'Done, everything is handled.'))

    // Then the Host sends one evidence rework back to the original child and marks it working again
    expect(reworks).toHaveLength(1)
    expect(reworks[0]?.targetId).toBe('child-1')
    expect(reworks[0]?.text).toContain('What I ran')
    expect(reworks[0]?.text).toContain('What it showed')
    expect(monitor.groupsFor('lead-1').running.map(item => item.sessionId)).toContain('child-1')
    expect(monitor.groupsFor('lead-1').completed).toHaveLength(0)

    // When the child runs a new epoch and replies with Chinese-labeled evidence sections
    monitor.handleSubagentStart(startInfo('r-2', 'child-1', 'lead-1'))
    monitor.handleSubagentEnd(endInfo('r-2', 'child-1', 'lead-1', '跑了什么：pnpm test\n显示了什么：105 个测试通过\n哪些没验证：无'))
    const completed = monitor.groupsFor('lead-1').completed
    expect(completed).toHaveLength(1)
    expect(completed[0]?.evidence?.ok).toBe(true)
    expect(reworks).toHaveLength(1)
  })

  it('operator sees a cold-resumed child session keep its used evidence rework budget instead of looping', () => {
    // Given a child session that already consumed its single evidence rework and was sent back
    const { monitor, reworks, lead, timers } = makeMonitor()
    monitor.handleSubagentStart(startInfo('r-1', 'child-1', 'lead-1'))
    monitor.handleSubagentEnd(endInfo('r-1', 'child-1', 'lead-1', 'Done, everything is handled.'))
    expect(reworks).toHaveLength(1)
    expect(monitor.groupsFor('lead-1').running.map(item => item.sessionId)).toEqual(['child-1'])

    // When the host cold-restores the same child session under a new runId and the second report still lacks evidence
    monitor.handleSubagentStart(startInfo('r-2', 'child-1', 'lead-1'))
    monitor.handleSubagentEnd(endInfo('r-2', 'child-1', 'lead-1', 'Still handled, no sections here either.'))
    timers.advance(8_000)

    // Then no second rework is sent, the thread stays done and the Lead digest flags evidence missing
    expect(reworks).toHaveLength(1)
    expect(reworks[0]?.targetId).toBe('child-1')
    const groups = monitor.groupsFor('lead-1')
    expect(groups.running).toHaveLength(0)
    expect(groups.completed.map(item => item.sessionId)).toEqual(['child-1'])
    expect(groups.completed[0]?.evidence?.ok).toBe(false)
    expect(lead.sent.at(-1)?.text ?? '').toContain('evidence missing')
  })

  it('operator gives a distinct child session its own evidence rework budget independent of an exhausted sibling', () => {
    // Given child-1 has exhausted its evidence rework budget and remains done with missing evidence
    const { monitor, reworks } = makeMonitor()
    monitor.handleSubagentStart(startInfo('r-1', 'child-1', 'lead-1'))
    monitor.handleSubagentEnd(endInfo('r-1', 'child-1', 'lead-1', 'Missing sections.'))
    monitor.handleSubagentStart(startInfo('r-2', 'child-1', 'lead-1'))
    monitor.handleSubagentEnd(endInfo('r-2', 'child-1', 'lead-1', 'Still missing sections.'))
    expect(reworks.map(item => item.targetId)).toEqual(['child-1'])

    // When a different child session starts and finishes with an evidence-free report
    monitor.handleSubagentStart(startInfo('r-3', 'child-2', 'lead-1'))
    monitor.handleSubagentEnd(endInfo('r-3', 'child-2', 'lead-1', 'Another child without evidence.'))

    // Then child-2 gets its own first rework while child-1 stays done and is not re-sent
    expect(reworks.map(item => item.targetId)).toEqual(['child-1', 'child-2'])
    const groups = monitor.groupsFor('lead-1')
    expect(groups.completed.map(item => item.sessionId)).toEqual(['child-1'])
    expect(groups.running.map(item => item.sessionId)).toEqual(['child-2'])
  })

  it('operator sees evidence parsing reject partial sections while accepting explicit none for unverified work', () => {
    // Given three candidate reports with different completeness
    // When each is evaluated against the three-section contract
    const partial = evaluateEvidenceReport('What I ran: go test ./...\nWhat it showed: ok')
    const complete = evaluateEvidenceReport('跑了什么：go test ./...\n显示了什么：全部通过\n哪些没验证：无')
    const emptyTail = evaluateEvidenceReport('What I ran: go test ./...\nWhat it showed: ok\nWhat I did not verify:')

    // Then only the complete report passes and missing fields are named precisely
    expect(partial.ok).toBe(false)
    expect(partial.missing).toEqual(['unverified'])
    expect(complete.ok).toBe(true)
    expect(complete.report.unverified).toBe('无')
    expect(emptyTail.missing).toEqual(['unverified'])
  })

  it('operator answers a child question over the Ask HTTP routes with 409 on stale version, wrong askId, and repeat submission', async () => {
    // Given a child thread paused on a question intercepted by the monitor
    const { monitor, lead, timers } = makeMonitor()
    monitor.handleSubagentStart(startInfo('r-1', 'child-1', 'lead-1'))
    let nextCalls = 0
    const localUi = Promise.withResolvers<{ answers: Array<{ id: string; selected: string[] }> }>()
    const waterfall = monitor.interceptQuestion({
      agent: { id: 'child-1' },
      questions: [{ id: 'q1', question: 'Pick plan?', options: [{ label: 'A' }, { label: 'B' }] }],
    }, async () => {
      nextCalls += 1
      return await localUi.promise
    })
    const routes = makeAgentsRoutes({} as unknown as AgentsHostService, () => true, undefined, monitor)

    // When a caller lists asks and submits a wrong version, a wrong askId, and then a valid answer twice
    const listed = await callRoute(routes, DSH_AGENTS_API_PREFIX + '/asks', 'GET')
    expect(listed.status).toBe(200)
    const ask = (listed.body.asks as Array<Record<string, unknown>>)[0]!
    const askId = String(ask.askId)
    const wrongVersion = await callRoute(routes, DSH_AGENTS_API_PREFIX + '/asks/answer', 'POST', {
      askId, version: 9, answers: [{ id: 'q1', selected: ['A'] }],
    })
    const wrongAsk = await callRoute(routes, DSH_AGENTS_API_PREFIX + '/asks/answer', 'POST', {
      askId: 'ask-other', version: 1, answers: [{ id: 'q1', selected: ['A'] }],
    })
    const ok = await callRoute(routes, DSH_AGENTS_API_PREFIX + '/asks/answer', 'POST', {
      askId, version: 1, answers: [{ id: 'q1', selected: ['A'] }],
    })
    const repeat = await callRoute(routes, DSH_AGENTS_API_PREFIX + '/asks/answer', 'POST', {
      askId, version: 1, answers: [{ id: 'q1', selected: ['B'] }],
    })

    // Then only the matching answer is accepted and delivered to the waiting tool call
    expect(wrongVersion.status).toBe(409)
    expect(wrongVersion.body.code).toBe('ask-version-mismatch')
    expect(wrongAsk.status).toBe(409)
    expect(wrongAsk.body.code).toBe('ask-stale')
    expect(ok.status).toBe(200)
    expect(repeat.status).toBe(409)
    expect(repeat.body.code).toBe('ask-already-answered')
    expect(await waterfall).toEqual({ answers: [{ id: 'q1', selected: ['A'] }] })
    localUi.resolve({ answers: [{ id: 'q1', selected: ['B'] }] })
    await Promise.resolve()
    expect(monitor.listAsks('child-1')).toHaveLength(0)
    timers.advance(8_000)
    const digestText = lead.inbox.nextTurn[0]?.content.map(b => b.type === 'text' ? b.text : '').join('') ?? ''
    expect(digestText).toContain('thread-1')
    expect(nextCalls).toBe(1)
  })

  it('operator sees a locally answered child question reject a later HTTP answer with 409 already-answered', async () => {
    // Given a child question where the local UI answers first
    const { monitor } = makeMonitor()
    monitor.handleSubagentStart(startInfo('r-1', 'child-1', 'lead-1'))
    const waterfall = monitor.interceptQuestion({
      agent: { id: 'child-1' },
      questions: [{ id: 'q1', question: 'Continue?', options: [{ label: 'Go' }] }],
    }, async () => ({ answers: [{ id: 'q1', selected: ['Go'] }] }))
    const routes = makeAgentsRoutes({} as unknown as AgentsHostService, () => true, undefined, monitor)

    // When the HTTP client tries to answer after the waterfall settled
    await waterfall
    const listed = monitor.listAsks('child-1')
    expect(listed).toHaveLength(0)
    const after = await callRoute(routes, DSH_AGENTS_API_PREFIX + '/asks/answer', 'POST', {
      askId: 'ask-1', version: 1, answers: [{ id: 'q1', selected: ['Go'] }],
    })

    // Then the late answer is refused as a duplicate rather than answered twice
    expect(after.status).toBe(409)
    expect(after.body.code).toBe('ask-already-answered')
  })

  it('operator can reuse the monitor openAsk seam for Host-owned confirmation asks', async () => {
    // Given a briefing confirmation Ask opened through the Host monitor
    const { monitor } = makeMonitor()
    const { ask, answer } = monitor.openAsk({
      source: 'question',
      title: 'Confirm briefing',
      questions: [{ id: 'b1', question: 'Approve this briefing?', options: [{ label: 'Approve' }] }],
    })

    // When the human answers through the Host ask ledger
    const receipt = monitor.answerAsk({ askId: ask.askId, version: 1, answers: [{ id: 'b1', selected: ['Approve'] }] })

    // Then the waiter resolves with that validated answer
    expect(receipt.askId).toBe(ask.askId)
    expect(await answer).toMatchObject({ askId: ask.askId, version: 1 })
    expect(monitor.listAsks()).toHaveLength(0)
  })

  it('operator closing an open Host Ask with closeAsk rejects its waiter, removes it from listAsks and returns false on repeat', async () => {
    // Given a Host-owned Ask opened via openAsk whose answer promise is still pending
    const { monitor } = makeMonitor()
    const opened = monitor.openAsk({
      source: 'question',
      title: 'Confirm budget change',
      questions: [{ id: 'b1', question: 'Raise budget?', options: [{ label: 'Approve' }] }],
    })
    const outcome = opened.answer.then(
      () => 'resolved',
      (error: unknown) => error,
    )
    expect(monitor.listAsks().map(ask => ask.askId)).toEqual([opened.ask.askId])

    // When closeAsk is called once with the default reason and then called again for the same askId
    const firstClosed = monitor.closeAsk(opened.ask.askId)
    const secondClosed = monitor.closeAsk(opened.ask.askId)
    const settled = await outcome

    // Then the waiter rejects with ask-not-pending, the ask is no longer listed and the second close reports false
    expect(firstClosed).toBe(true)
    expect(secondClosed).toBe(false)
    expect(settled).toBeInstanceOf(UnifiedAskError)
    expect((settled as UnifiedAskError).code).toBe('ask-not-pending')
    expect(monitor.listAsks()).toHaveLength(0)
  })

  it('operator sees rework prompts and digests state the evidence contract explicitly', () => {
    // Given a missing-evidence list and an empty grouped digest
    // When both prompts are built
    const rework = buildEvidenceReworkPrompt(['ran', 'unverified'])
    const digest = buildLeadDigest(groupLeadThreads([])).text

    // Then the rework names the missing sections and the digest carries all three groups with replacement semantics
    expect(rework).toContain('What I ran')
    expect(rework).toContain('What I did not verify')
    expect(digest).toContain('Needs you (需要你) (0)')
    expect(digest).toContain('Completed (已完成) (0)')
    expect(digest).toContain('Running (运行中) (0)')
    expect(digest).toContain('replaces earlier status digests')
  })
})
