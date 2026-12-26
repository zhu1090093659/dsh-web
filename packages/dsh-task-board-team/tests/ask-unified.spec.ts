import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UnifiedAskError, UnifiedAskLedger, createUnifiedAsk } from '../src/core/ask.ts'
import { makeTeamQuestionRoutes } from '../src/host/routes.ts'
import type { QuestionRouter } from '../src/host/questions.ts'
import { flush, makeHarness, type Harness } from './support/harness.ts'

let harness: Harness | undefined

afterEach(() => {
  harness?.release()
  harness = undefined
  vi.useRealTimers()
})

async function claimedSession(current: Harness): Promise<{ taskId: string; sessionId: string }> {
  current.hub.addIssue({ assigneeAgentId: 'agent_1' })
  await current.service().sweep()
  await flush()
  const task = current.tasks()[0]!
  const execution = task.executions[task.executions.length - 1]!
  const sessionId = execution.sessionId ?? 'session-1'
  if (execution.sessionId === undefined) current.ledger.attachSession(task.id, execution.id, sessionId)
  return { taskId: task.id, sessionId }
}

function requestOf(sessionId: string) {
  return {
    questions: [{
      id: 'q1',
      question: 'Ship it?',
      header: 'Confirm',
      options: [{ label: 'yes', description: 'ship today' }, { label: 'no' }],
    }],
    agent: { id: sessionId },
  }
}

interface RouteReply { status: number; body: Record<string, unknown> }

async function invokeRoute(
  router: QuestionRouter | undefined,
  path: '/api/task-board-team/asks' | '/api/task-board-team/asks/answer',
  method: string,
  body?: unknown,
  remoteAddress = '127.0.0.1',
): Promise<RouteReply> {
  const route = makeTeamQuestionRoutes(() => router).find(candidate => candidate.path === path)
  if (route === undefined) throw new Error('route missing')
  const req = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), {
    method,
    headers: { host: '127.0.0.1:8099' },
    socket: { remoteAddress },
  }) as unknown as IncomingMessage
  return await new Promise<RouteReply>((resolve) => {
    const res = {
      status: 200,
      writeHead(code: number) { this.status = code; return this },
      end(raw?: string) {
        resolve({ status: this.status, body: raw === undefined || raw === '' ? {} : JSON.parse(raw) as Record<string, unknown> })
      },
    }
    void route.handler(req, res as unknown as ServerResponse)
  })
}

describe('unified team Ask', () => {
  it('operator sees pending question cards carry a unified Ask with askId and version and publish them on the hub', async () => {
    // Given a claimed mirror card session
    harness = makeHarness()
    const { sessionId } = await claimedSession(harness)
    const router = harness.service().questions

    // When the session asks a question
    const pending = router.request(requestOf(sessionId), async () => ({ answers: [] }))
    await flush()

    // Then the Host view exposes the unified Ask and the hub stored ask_id and ask_version
    const views = router.pending()
    expect(views).toHaveLength(1)
    const view = views[0]!
    expect(view.askId).toBe(view.id)
    expect(view.version).toBe(1)
    expect(view.ask?.askId).toBe(view.askId)
    expect(view.ask?.version).toBe(1)
    expect(view.ask?.source).toBe('question')
    expect(view.ask?.questions[0]?.question).toBe('Ship it?')
    expect(view.ask?.questions[0]?.options.map(option => option.label)).toEqual(['yes', 'no'])
    const hubQuestion = [...harness.hub.questions.values()][0]!
    expect(hubQuestion.askId).toBe(view.askId)
    expect(hubQuestion.askVersion).toBe(1)
    expect(harness.hub.contractProblems).toEqual([])
    expect(harness.service().summary().pendingQuestions[0]?.askId).toBe(view.askId)

    harness.hub.expire(String(hubQuestion.id), 'issue_1')
    await pending
  })

  it('operator answers over the Host route and gets 409 for stale versions, stale askIds, and repeated answers', async () => {
    // Given a pending unified Ask on the router
    harness = makeHarness()
    const { sessionId } = await claimedSession(harness)
    const router = harness.service().questions
    let delegated = 0
    const pending = router.request(requestOf(sessionId), async () => {
      delegated += 1
      return { answers: [{ id: 'q1', selected: ['no'] }] }
    })
    await flush()
    const askId = router.pending()[0]!.askId

    // When the first answer arrives over HTTP
    const listed = await invokeRoute(router, '/api/task-board-team/asks', 'GET')
    expect(listed.status).toBe(200)
    const ok = await invokeRoute(router, '/api/task-board-team/asks/answer', 'POST', {
      askId, version: 1, selected: ['yes'], custom: 'ship now',
    })

    // Then it resolves the session once, dismisses the hub card, and rejects repeats and stale versions with 409
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ ok: true, askId, version: 1 })
    expect(await pending).toEqual({ answers: [{ id: 'q1', selected: ['yes'], custom: 'ship now' }] })
    expect(delegated).toBe(0)
    expect(router.pending()).toHaveLength(0)
    expect([...harness.hub.questions.values()][0]?.status).toBe('dismissed')

    const repeat = await invokeRoute(router, '/api/task-board-team/asks/answer', 'POST', {
      askId, version: 1, selected: ['no'],
    })
    expect(repeat.status).toBe(409)
    expect(repeat.body.code).toBe('ask-already-answered')

    const staleAsk = await invokeRoute(router, '/api/task-board-team/asks/answer', 'POST', {
      askId: 'ask-retired', version: 1, selected: ['no'],
    })
    expect(staleAsk.status).toBe(409)
    expect(staleAsk.body.code).toBe('ask-stale')
  })

  it('operator sees stale versions, invalid choices, and non-loopback callers refused without burning the pending question', async () => {
    // Given an open unified Ask with two single-choice options
    vi.useFakeTimers()
    harness = makeHarness()
    const { sessionId } = await claimedSession(harness)
    const router = harness.service().questions
    const pending = router.request(requestOf(sessionId), async () => ({ answers: [] }))
    await flush()
    const askId = router.pending()[0]!.askId

    // When stale versions, bad options, and a proxied caller submit answers
    const wrongVersion = await invokeRoute(router, '/api/task-board-team/asks/answer', 'POST', {
      askId, version: 2, selected: ['yes'],
    })
    const badOption = await invokeRoute(router, '/api/task-board-team/asks/answer', 'POST', {
      askId, version: 1, selected: ['maybe'],
    })
    const multiOnSingle = await invokeRoute(router, '/api/task-board-team/asks/answer', 'POST', {
      askId, version: 1, selected: ['yes', 'no'],
    })
    const remote = await invokeRoute(router, '/api/task-board-team/asks/answer', 'POST', {
      askId, version: 1, selected: ['yes'],
    }, '10.0.0.8')

    // Then each is refused with its own status and the question stays pending until a valid answer lands
    expect(wrongVersion.status).toBe(409)
    expect(wrongVersion.body.code).toBe('ask-version-mismatch')
    expect(badOption.status).toBe(400)
    expect(multiOnSingle.status).toBe(400)
    expect(remote.status).toBe(403)
    expect(router.pending()).toHaveLength(1)

    const valid = await invokeRoute(router, '/api/task-board-team/asks/answer', 'POST', {
      askId, version: 1, selected: ['no'],
    })
    expect(valid.status).toBe(200)
    expect((await pending).answers[0]?.selected).toEqual(['no'])
  })

  it('operator sees two simultaneous answers on the Host settle the question exactly once', async () => {
    // Given one pending question on the router
    harness = makeHarness()
    const { sessionId } = await claimedSession(harness)
    const router = harness.service().questions
    const pending = router.request(requestOf(sessionId), async () => ({ answers: [] }))
    await flush()
    const askId = router.pending()[0]!.askId

    // When two answers race on the same tick
    const results = await Promise.allSettled([
      router.answer({ askId, version: 1, selected: ['yes'] }),
      router.answer({ askId, version: 1, selected: ['no'] }),
    ])

    // Then exactly one wins and the loser gets the 409 duplicate-answer code
    const fulfilled = results.filter(entry => entry.status === 'fulfilled')
    const rejected = results.filter(entry => entry.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    const reason = (rejected[0] as PromiseRejectedResult).reason
    expect(reason).toBeInstanceOf(UnifiedAskError)
    expect((reason as UnifiedAskError).code).toBe('ask-already-answered')
    expect((reason as UnifiedAskError).status).toBe(409)
    const delivered = (await pending).answers[0]?.selected[0]
    expect(delivered === 'yes' || delivered === 'no').toBe(true)
  })

  it('operator sees hub answer events with a stale version or repeated delivery refused', async () => {
    // Given a question reported to the hub
    harness = makeHarness()
    const { sessionId } = await claimedSession(harness)
    const router = harness.service().questions
    const pending = router.request(requestOf(sessionId), async () => ({ answers: [] }))
    await flush()
    const hubQuestionId = [...harness.hub.questions.keys()][0]!

    // When a stale-version event and then a duplicate event arrive
    const staleAccepted = router.answered({ question_id: hubQuestionId, ask_id: 'wrong-ask', ask_version: 1, answer: { selected: ['yes'] } })
    const wrongVerAccepted = router.answered({ question_id: hubQuestionId, ask_version: 7, answer: { selected: ['yes'] } })

    // Then neither settles the ask, while a matching hub answer settles once and its replay is dropped
    expect(staleAccepted).toBe(false)
    expect(wrongVerAccepted).toBe(false)
    expect(router.pending()).toHaveLength(1)
    expect(router.answered({ question_id: hubQuestionId, answer: { selected: ['yes'] } })).toBe(true)
    expect(router.answered({ question_id: hubQuestionId, answer: { selected: ['no'] } })).toBe(false)
    expect(await pending).toEqual({ answers: [{ id: 'q1', selected: ['yes'] }] })
    await expect(router.answer({ askId: router.pending()[0]?.askId ?? 'ask-1', version: 1, selected: ['no'] })).rejects.toMatchObject({ status: 409 })
  })

  it('operator sees version bumps in the ledger reject earlier versions and rollback only matching receipts', () => {
    // Given a ledger holding one open Ask at version 1
    const ledger = new UnifiedAskLedger()
    const first = createUnifiedAsk({
      askId: 'ask-ledger-1', source: 'question', createdAt: 1000,
      questions: [{ id: 'q', question: 'Proceed?', options: [{ label: 'ok' }] }],
    })
    ledger.open(first)

    // When the Ask is revised to version 2 and an answer for version 1 arrives
    ledger.revise('ask-ledger-1', { detail: 'Updated context' })
    let staleError: unknown
    try {
      ledger.answer({ askId: 'ask-ledger-1', version: 1, selected: ['ok'] })
    } catch (error) {
      staleError = error
    }

    // Then version 1 is a 409 version mismatch, while version 2 answers once and keeps a guarded rollback receipt
    expect((staleError as UnifiedAskError).code).toBe('ask-version-mismatch')
    expect((staleError as UnifiedAskError).status).toBe(409)
    const claimed = ledger.answer({ askId: 'ask-ledger-1', version: 2, selected: ['ok'] })
    expect(ledger.reopen('ask-ledger-1', Symbol('other'))).toBe(false)
    expect(ledger.reopen('ask-ledger-1', claimed.receipt)).toBe(true)
    expect(ledger.get('ask-ledger-1')?.version).toBe(2)
    ledger.close('ask-ledger-1', 'expired')
    try {
      ledger.answer({ askId: 'ask-ledger-1', version: 2, selected: ['ok'] })
    } catch (error) {
      staleError = error
    }
    expect((staleError as UnifiedAskError).code).toBe('ask-not-pending')
    expect((staleError as UnifiedAskError).status).toBe(409)
  })
})
