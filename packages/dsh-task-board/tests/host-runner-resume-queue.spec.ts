import { describe, expect, it } from 'vitest'
import { createTask, type TaskRecord } from '../src/core/tasks.ts'
import { HostExecutionRunner, type GatewayPeer, type TaskBoardWorkspaceRegistry } from '../src/host-runner.ts'

interface WireRequest {
  namespace: string
  method: string
  args: Record<string, unknown>
  peer: GatewayPeer
  signal?: AbortSignal
}

interface FakeGatewayOptions {
  listItems?: Array<{ sessionId: string; running: boolean }>
  projectionsFor?: (sessionId: string) => unknown
  onResumeQueue?: (sessionId: string) => unknown
  onPrompt?: (request: Record<string, unknown>) => unknown
}

function makeGateway(options: FakeGatewayOptions = {}) {
  const calls: Array<{ namespace: string; method: string; args: Record<string, unknown> }> = []
  const gateway = {
    async invoke(request: WireRequest): Promise<unknown> {
      calls.push({ namespace: request.namespace, method: request.method, args: request.args })
      const { namespace, method, args } = request
      if (namespace === 'agentPresets' && method === 'list') return { presets: [{ id: 'preset-a', isDefault: false }] }
      if (namespace === 'session' && method === 'create') return { sessionId: 'session-new' }
      if (namespace === 'session' && method === 'rename') return { title: 'Run me' }
      if (namespace === 'session' && method === 'projections') {
        if (options.projectionsFor !== undefined) return options.projectionsFor(String((args.request as Record<string, unknown>).sessionId))
        return { asOfSeq: 1, values: { agentPreset: 'preset-a' } }
      }
      if (namespace === 'session' && method === 'list') {
        return { items: options.listItems ?? [] }
      }
      if (namespace === 'session' && method === 'resumeQueue') {
        const sessionId = String((args.request as Record<string, unknown>).sessionId)
        return options.onResumeQueue === undefined ? { accepted: true } : options.onResumeQueue(sessionId)
      }
      if (namespace === 'session' && method === 'prompt') {
        const payload = args.request as Record<string, unknown>
        return options.onPrompt === undefined ? { accepted: true } : options.onPrompt(payload)
      }
      throw new Error('unexpected gateway endpoint ' + namespace + '/' + method)
    },
  }
  const registry: TaskBoardWorkspaceRegistry = { list: () => [{ id: 'workspace-a' }] as never }
  const runner = new HostExecutionRunner(gateway, undefined, registry)
  return { runner, calls }
}

function taskWithoutPins(): TaskRecord {
  return {
    ...createTask({ title: 'Run me', description: '', prompt: 'fresh task body' }, 1, 'task-a'),
    workspaceId: 'workspace-a',
    mode: 'preset-a',
  }
}

describe('HostExecutionRunner queue resumption', () => {
  it('user fresh launch, reused launch, and followUp each send only one session/prompt and never call session/resumeQueue', async () => {
    // Given a host that exposes session/resumeQueue alongside session/prompt
    const fake = makeGateway({ projectionsFor: () => ({ values: { agentPreset: 'preset-a' } }) })
    const task = taskWithoutPins()

    // When the board launches fresh, launches on a reused session, and sends a follow-up
    await fake.runner.launch(task)
    await fake.runner.launch(task, { reuseSessionId: 'session-reused' })
    await fake.runner.followUp('session-reused', 'follow-up body')

    // Then only new-prompt calls went to session/prompt and resumeQueue was never invoked
    const prompts = fake.calls.filter(call => call.method === 'prompt').map(call => call.args.request as { sessionId: string; content: unknown[] })
    const resumes = fake.calls.filter(call => call.method === 'resumeQueue')
    expect(resumes).toEqual([])
    expect(prompts.map(entry => [entry.sessionId, entry.content.length])).toEqual([
      ['session-new', 1],
      ['session-reused', 1],
      ['session-reused', 1],
    ])
  })

  it('user resuming an idle session with pending inbox calls session/resumeQueue once and inserts no prompt', async () => {
    // Given an idle session with two pending next-turn inbox entries
    const fake = makeGateway({
      listItems: [{ sessionId: 'session-idle', running: false }],
      projectionsFor: () => ({
        values: { inbox: { 'next-turn': [{ id: 'm1', text: 'already queued' }, { id: 'm2' }], 'next-step': [] } },
      }),
    })

    // When resumeQueue runs
    const outcome = await fake.runner.resumeQueue('session-idle')

    // Then session/resumeQueue was called once with the exact wire args and session/prompt was never called
    const resumes = fake.calls.filter(call => call.method === 'resumeQueue')
    const prompts = fake.calls.filter(call => call.method === 'prompt')
    expect(outcome).toEqual({ resumed: true, via: 'resumeQueue' })
    expect(resumes.map(call => call.args)).toEqual([{ request: { sessionId: 'session-idle' } }])
    expect(prompts).toEqual([])
  })

  it('operator resuming a cold idle persisted session reads non-activating projections and lets resumeQueue restore it', async () => {
    // Given a cold persisted session listed idle whose inbox projection carries pending next-step input
    const fake = makeGateway({
      listItems: [{ sessionId: 'session-cold', running: false }],
      projectionsFor: () => ({
        values: { inbox: { 'next-turn': [], 'next-step': [{ id: 'step-1' }] } },
      }),
    })

    // When resumeQueue runs on the cold session id
    const outcome = await fake.runner.resumeQueue('session-cold')

    // Then only list, projections, and resumeQueue ran (no create and no prompt insertion)
    const methods = fake.calls.map(call => call.method)
    expect(outcome).toEqual({ resumed: true, via: 'resumeQueue' })
    expect(methods).toEqual(['list', 'projections', 'resumeQueue'])
  })

  it('operator skips resumeQueue when the executor is already running and when the inbox is already empty', async () => {
    // Given one running session with pending inbox and one idle session with an empty inbox
    const fake = makeGateway({
      listItems: [
        { sessionId: 'session-busy', running: true },
        { sessionId: 'session-drained', running: false },
      ],
      projectionsFor: sessionId => ({
        values: {
          inbox: sessionId === 'session-busy'
            ? { 'next-turn': [{ id: 'm1' }], 'next-step': [] }
            : { 'next-turn': [], 'next-step': [] },
        },
      }),
    })

    // When resumeQueue is asked for both sessions
    const busyOutcome = await fake.runner.resumeQueue('session-busy')
    const drainedOutcome = await fake.runner.resumeQueue('session-drained')

    // Then both converge without calling session/resumeQueue or inserting prompts
    expect(busyOutcome).toEqual({ resumed: false, reason: 'running' })
    expect(drainedOutcome).toEqual({ resumed: false, reason: 'queue-empty' })
    expect(fake.calls.filter(call => call.method === 'resumeQueue')).toEqual([])
    expect(fake.calls.filter(call => call.method === 'prompt')).toEqual([])
  })

  it('operator refuses to resume a missing session reported null by session/projections', async () => {
    // Given a session absent from the roster and answered null by session/projections
    const fake = makeGateway({ listItems: [], projectionsFor: () => null })

    // When resumeQueue runs
    const outcome = await fake.runner.resumeQueue('session-missing')

    // Then it reports not-found and never calls resumeQueue or prompt
    expect(outcome).toEqual({ resumed: false, reason: 'not-found' })
    expect(fake.calls.filter(call => call.method === 'resumeQueue')).toEqual([])
    expect(fake.calls.filter(call => call.method === 'prompt')).toEqual([])
  })

  it('user on an old host without session/resumeQueue returns unsupported without prompt and caches endpoint absence', async () => {
    // Given a gateway that answers invocation-unavailable for session/resumeQueue and holds pending text
    const fake = makeGateway({
      listItems: [{ sessionId: 'session-old', running: false }],
      projectionsFor: () => ({
        values: { inbox: { 'next-turn': [{ id: 'm1', text: 'queued secret text' }], 'next-step': [] } },
      }),
      onResumeQueue: () => {
        throw Object.assign(new Error('no active Remote method exports session/resumeQueue'), { code: 'gateway/invocation-unavailable' })
      },
    })

    // When resumeQueue runs twice on the same runner
    const first = await fake.runner.resumeQueue('session-old')
    const callsAfterFirst = fake.calls.length
    const second = await fake.runner.resumeQueue('session-other')

    // Then both answer unsupported, session/prompt never ran, and the second call issued zero RPCs
    expect(first).toEqual({ resumed: false, reason: 'unsupported' })
    expect(second).toEqual({ resumed: false, reason: 'unsupported' })
    expect(fake.calls.map(call => call.method)).toEqual(['list', 'projections', 'resumeQueue'])
    expect(fake.calls.length).toBe(callsAfterFirst)
    expect(fake.calls.filter(call => call.method === 'prompt')).toEqual([])
    expect(JSON.stringify(fake.calls)).not.toContain('queued secret text')
  })

  it('operator on hosts with withdrawn or unavailable session/resumeQueue returns unsupported without prompt', async () => {
    // Given two runners whose hosts report method-unavailable and definition-unavailable respectively
    const codes = ['method-unavailable', 'gateway/definition-unavailable']
    const runners = codes.map(code => makeGateway({
      listItems: [{ sessionId: 'session-old-2', running: false }],
      projectionsFor: () => ({
        values: { inbox: { 'next-turn': [{ id: 'm1' }], 'next-step': [] } },
      }),
      onResumeQueue: () => {
        throw Object.assign(new Error('endpoint unavailable: ' + code), { code })
      },
    }))

    // When each runner attempts to resume an idle session with pending inbox
    const outcomes = await Promise.all(runners.map(fake => fake.runner.resumeQueue('session-old-2')))

    // Then both report unsupported and neither issues session/prompt
    expect(outcomes).toEqual([
      { resumed: false, reason: 'unsupported' },
      { resumed: false, reason: 'unsupported' },
    ])
    expect(runners.map(fake => fake.calls.filter(call => call.method === 'prompt'))).toEqual([[], []])
  })

  it('operator transient precheck failure returns precheck-failed and the next call resumes normally', async () => {
    // Given a gateway whose session/projections read fails once and then serves a pending inbox
    let projectionsAttempts = 0
    const fake = makeGateway({
      listItems: [{ sessionId: 'session-flaky', running: false }],
      projectionsFor: () => {
        projectionsAttempts += 1
        if (projectionsAttempts === 1) throw new Error('projections temporarily offline')
        return { values: { inbox: { 'next-turn': [{ id: 'm1' }], 'next-step': [] } } }
      },
    })

    // When resumeQueue runs while precheck fails and then after precheck recovers
    const first = await fake.runner.resumeQueue('session-flaky')
    const afterFirstMethods = fake.calls.map(call => call.method)
    const second = await fake.runner.resumeQueue('session-flaky')

    // Then the first call made no wake RPC and the second reached session/resumeQueue once without prompt
    expect(first).toEqual({ resumed: false, reason: 'precheck-failed' })
    expect(afterFirstMethods).toEqual(['list', 'projections'])
    expect(second).toEqual({ resumed: true, via: 'resumeQueue' })
    expect(fake.calls.map(call => call.method)).toEqual(['list', 'projections', 'list', 'projections', 'resumeQueue'])
  })

  it('operator propagates business refusals from session/resumeQueue without caching absence or calling session/prompt', async () => {
    // Given a new host where resumeQueue rejects a subagent ownership or internal business error
    const businessError = Object.assign(new Error('subagent ownership mismatch'), { code: 'session/agent-busy' })
    const fake = makeGateway({
      listItems: [{ sessionId: 'session-child', running: false }],
      projectionsFor: () => ({
        values: { inbox: { 'next-turn': [{ id: 'm1' }], 'next-step': [] } },
      }),
      onResumeQueue: () => { throw businessError },
    })

    // When resumeQueue runs twice
    const first = fake.runner.resumeQueue('session-child')
    const second = fake.runner.resumeQueue('session-child')

    // Then both reject with the exact business error, resumeQueue is retried (not cached absent), and prompt stays unused
    await expect(first).rejects.toBe(businessError)
    await expect(second).rejects.toBe(businessError)
    expect(fake.calls.filter(call => call.method === 'resumeQueue')).toHaveLength(2)
    expect(fake.calls.filter(call => call.method === 'prompt')).toEqual([])
  })

  it('operator supplying sessions and wake:false skips session/list and never issues resume or prompt RPC', async () => {
    // Given a runner whose host has a pending inbox and a cached idle roster row
    const fake = makeGateway({
      projectionsFor: () => ({ values: { inbox: { 'next-turn': [{ id: 'm1' }], 'next-step': [] } } }),
    })
    const cachedSessions = [{ sessionId: 'session-idle', running: false }] as never

    // When check-only and running-guard calls run with cached sessions
    const checkOnly = await fake.runner.resumeQueue('session-idle', { sessions: cachedSessions, wake: false })
    const busyGuard = await fake.runner.resumeQueue('session-idle', { sessions: [{ sessionId: 'session-idle', running: true }] as never })

    // Then check-only only read projections and running guard made zero gateway calls
    expect(checkOnly).toEqual({ resumed: false, reason: 'inbox-pending' })
    expect(busyGuard).toEqual({ resumed: false, reason: 'running' })
    expect(fake.calls.map(call => call.method)).toEqual(['projections'])
  })
})
