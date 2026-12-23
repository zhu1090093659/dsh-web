import { describe, expect, it } from 'vitest'
import { resumeSessionQueue } from '../src/core/queue-resume.ts'
import { answerOf, ControllableStream, makeConnection, requestFrame, type RecordedCall } from './support/harness.ts'

function installSessionHandler(
  gateway: { handler: (call: RecordedCall) => Promise<unknown> },
  options: {
    items?: Array<{ sessionId: string; running: boolean }>
    projections?: unknown
    onResumeQueue?: (sessionId: string) => unknown
    onPrompt?: (request: Record<string, unknown>) => unknown
  } = {},
): void {
  gateway.handler = async (call: RecordedCall): Promise<unknown> => {
    if (call.namespace !== 'session') throw new Error('unexpected namespace ' + call.namespace)
    if (call.method === 'list') return { items: options.items ?? [] }
    if (call.method === 'projections') return options.projections === undefined
      ? { values: { inbox: { 'next-turn': [{ id: 'q1' }], 'next-step': [] } } }
      : options.projections
    if (call.method === 'resumeQueue') {
      const sessionId = String((call.args.request as Record<string, unknown>).sessionId)
      return options.onResumeQueue === undefined ? { accepted: true } : options.onResumeQueue(sessionId)
    }
    if (call.method === 'prompt') {
      const request = call.args.request as Record<string, unknown>
      return options.onPrompt === undefined ? { accepted: true } : options.onPrompt(request)
    }
    if (call.method === 'cancel') return { accepted: true }
    throw new Error('unexpected session method ' + call.method)
  }
}

function callsOf(gateway: { invocations: readonly RecordedCall[] }, method: string): RecordedCall[] {
  return gateway.invocations.filter(call => call.namespace === 'session' && call.method === method)
}

describe('dsh-remote-bridge queue resumption', () => {
  it('user sending session.prompt on a host with resumeQueue still delivers one queued prompt and never calls resumeQueue', async () => {
    // Given a paired bridge connection on a host that serves both session/prompt and session/resumeQueue
    const harness = makeConnection({ paired: true })
    harness.gateway.follow = call => new ControllableStream().attach(call.signal).iterable()
    installSessionHandler(harness.gateway)

    // When the phone sends a new prompt
    await harness.connection.handleText(requestFrame(1, 'session.prompt', { sessionId: 's-1', text: 'new instruction', requestId: 'req-1' }))

    // Then session/prompt ran once in queue mode and session/resumeQueue was never called
    expect(answerOf(harness, 1).r).toEqual({ accepted: true })
    expect(callsOf(harness.gateway, 'resumeQueue')).toEqual([])
    const prompts = callsOf(harness.gateway, 'prompt').map(call => call.args)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toMatchObject({
      request: { sessionId: 's-1', requestId: 'req-1', mode: 'queue', content: [{ type: 'text', text: 'new instruction' }] },
    })
  })

  it('user resuming an idle session with a pending inbox via resumeSessionQueue calls session/resumeQueue once and no prompt', async () => {
    // Given an idle session whose inbox projection has one queued message
    const harness = makeConnection({ paired: true })
    installSessionHandler(harness.gateway, {
      items: [{ sessionId: 's-idle', running: false }],
      projections: { values: { inbox: { 'next-turn': [{ id: 'q1', text: 'pending text' }], 'next-step': [] } } },
    })

    // When resumeQueue is invoked
    const outcome = await resumeSessionQueue({ gateway: harness.gateway, peer: harness.ownerPeer }, 's-idle')

    // Then session/resumeQueue was called once with request args and session/prompt was never called
    expect(outcome).toEqual({ ok: true, r: { accepted: true, resumed: true } })
    expect(callsOf(harness.gateway, 'resumeQueue').map(call => call.args)).toEqual([{ request: { sessionId: 's-idle' } }])
    expect(callsOf(harness.gateway, 'prompt')).toEqual([])
  })

  it('operator resuming a cold ordinary session delegates cold restoration to session/resumeQueue without session/create', async () => {
    // Given a cold persisted session reported idle by session/list with pending next-turn inbox
    const harness = makeConnection({ paired: true })
    installSessionHandler(harness.gateway, {
      items: [{ sessionId: 's-cold', running: false }],
      projections: { values: { inbox: { 'next-turn': [{ id: 'q-cold' }], 'next-step': [] } } },
    })

    // When resumeQueue runs on the cold session
    const outcome = await resumeSessionQueue({ gateway: harness.gateway, peer: harness.ownerPeer }, 's-cold')

    // Then only list, projections, and resumeQueue were invoked on session namespace
    const methods = harness.gateway.invocations.map(call => `${call.namespace}/${call.method}`)
    expect(outcome).toEqual({ ok: true, r: { accepted: true, resumed: true } })
    expect(methods).toEqual(['session/list', 'session/projections', 'session/resumeQueue'])
  })

  it('operator converges running and already-drained sessions without calling session/resumeQueue or prompt', async () => {
    // Given a running session with pending work and an idle session with drained inbox
    const harness = makeConnection({ paired: true })
    installSessionHandler(harness.gateway, {
      items: [
        { sessionId: 's-running', running: true },
        { sessionId: 's-empty', running: false },
      ],
      projections: { values: { inbox: { 'next-turn': [], 'next-step': [] } } },
    })

    // When both sessions are asked to resume
    const running = await resumeSessionQueue({ gateway: harness.gateway, peer: harness.ownerPeer }, 's-running')
    const drained = await resumeSessionQueue({ gateway: harness.gateway, peer: harness.ownerPeer }, 's-empty')

    // Then both resolve idempotently with no resumeQueue RPC and no prompt insertion
    expect(running).toEqual({ ok: true, r: { accepted: true, resumed: false, reason: 'running' } })
    expect(drained).toEqual({ ok: true, r: { accepted: true, resumed: false, reason: 'queue-empty' } })
    expect(callsOf(harness.gateway, 'resumeQueue')).toEqual([])
    expect(callsOf(harness.gateway, 'prompt')).toEqual([])
  })

  it('operator gets session/not-found for a missing session and invalid-args for an empty id without any wake call', async () => {
    // Given session/projections answering null for a nonexistent session
    const harness = makeConnection({ paired: true })
    installSessionHandler(harness.gateway, { items: [], projections: null })

    // When resumeQueue is called with a missing session and an empty session id
    const missing = await resumeSessionQueue({ gateway: harness.gateway, peer: harness.ownerPeer }, 's-missing')
    const invalid = await resumeSessionQueue({ gateway: harness.gateway, peer: harness.ownerPeer }, '')

    // Then both are explicit refusals and neither resumeQueue nor prompt was called
    expect(missing).toEqual({ ok: false, code: 'session/not-found', msg: 'session s-missing does not exist on this host', stage: 'precheck' })
    expect(invalid).toEqual({ ok: false, code: 'invalid-args', msg: 'resumeQueue requires sessionId', stage: 'precheck' })
    expect(callsOf(harness.gateway, 'resumeQueue')).toEqual([])
    expect(callsOf(harness.gateway, 'prompt')).toEqual([])
  })

  it('user on an old host without session/resumeQueue returns resume-queue-unsupported without prompt and caches absence', async () => {
    // Given a host that rejects session/resumeQueue with gateway/invocation-unavailable and holds queued text
    const harness = makeConnection({ paired: true })
    installSessionHandler(harness.gateway, {
      items: [{ sessionId: 's-old', running: false }],
      projections: { values: { inbox: { 'next-turn': [{ id: 'q1', text: 'do not repeat me' }], 'next-step': [] } } },
      onResumeQueue: () => {
        throw Object.assign(new Error('no active Remote method exports session/resumeQueue'), { code: 'gateway/invocation-unavailable' })
      },
    })
    const cache = { endpointAbsent: false }

    // When resumeSessionQueue runs twice sharing the endpoint cache
    const first = await resumeSessionQueue({ gateway: harness.gateway, peer: harness.ownerPeer, cache }, 's-old')
    const invocationsAfterFirst = harness.gateway.invocations.length
    const second = await resumeSessionQueue({ gateway: harness.gateway, peer: harness.ownerPeer, cache }, 's-other')

    // Then both fail as unsupported at precheck, cache is marked, and no prompt or extra gateway RPC ran
    expect(first).toEqual({
      ok: false,
      code: 'resume-queue-unsupported',
      msg: 'session/resumeQueue is not available on this host',
      stage: 'precheck',
    })
    expect(second).toEqual(first)
    expect(cache.endpointAbsent).toBe(true)
    expect(callsOf(harness.gateway, 'resumeQueue')).toHaveLength(1)
    expect(callsOf(harness.gateway, 'prompt')).toEqual([])
    expect(harness.gateway.invocations.length).toBe(invocationsAfterFirst)
    expect(JSON.stringify(harness.gateway.invocations.map(call => call.args))).not.toContain('do not repeat me')
  })

  it('operator withdrawn or method-unavailable resumeQueue endpoints also return resume-queue-unsupported without prompt', async () => {
    // Given two harnesses whose session/resumeQueue answers definition-unavailable or method-unavailable
    const codes = ['gateway/definition-unavailable', 'method-unavailable']
    const harnesses = codes.map(code => {
      const harness = makeConnection({ paired: true })
      installSessionHandler(harness.gateway, {
        items: [{ sessionId: 's-old-2', running: false }],
        onResumeQueue: () => { throw Object.assign(new Error('endpoint unavailable'), { code }) },
        onPrompt: () => { throw Object.assign(new Error('generation continuation is unavailable'), { code: 'session/agent-busy' }) },
      })
      return harness
    })

    // When resumeSessionQueue is called on each harness
    const outcomes = []
    for (const harness of harnesses) {
      const outcome = await resumeSessionQueue({ gateway: harness.gateway, peer: harness.ownerPeer }, 's-old-2')
      outcomes.push({ outcome, prompts: callsOf(harness.gateway, 'prompt').length })
    }

    // Then both return resume-queue-unsupported without ever calling session/prompt
    expect(outcomes).toEqual([
      { outcome: { ok: false, code: 'resume-queue-unsupported', msg: 'session/resumeQueue is not available on this host', stage: 'precheck' }, prompts: 0 },
      { outcome: { ok: false, code: 'resume-queue-unsupported', msg: 'session/resumeQueue is not available on this host', stage: 'precheck' }, prompts: 0 },
    ])
  })

  it('operator keeps business error codes from session/resumeQueue and never falls back to prompt', async () => {
    // Given session/resumeQueue rejecting with an ownership error code
    const harness = makeConnection({ paired: true })
    installSessionHandler(harness.gateway, {
      items: [{ sessionId: 's-owned', running: false }],
      onResumeQueue: () => {
        throw Object.assign(new Error('subagent queue ownership refused'), { code: 'session/subagent-owned' })
      },
    })

    // When resumeQueue is called
    const outcome = await resumeSessionQueue({ gateway: harness.gateway, peer: harness.ownerPeer }, 's-owned')

    // Then the business code and message cross unchanged and no prompt fallback ran
    expect(outcome).toEqual({ ok: false, code: 'session/subagent-owned', msg: 'subagent queue ownership refused', stage: 'resume' })
    expect(callsOf(harness.gateway, 'resumeQueue')).toHaveLength(1)
    expect(callsOf(harness.gateway, 'prompt')).toEqual([])
  })
})
