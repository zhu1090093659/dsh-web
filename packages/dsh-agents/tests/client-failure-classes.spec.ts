// @vitest-environment jsdom
import { isDeepStrictEqual } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentsApiError, createAgentsTransport } from '../src/client/host-api.ts'
import { t } from '../src/client/locales.ts'
import type { AgentsStateView } from '../src/protocol.ts'

const EMPTY_STATE: AgentsStateView = { teams: [], runs: [], host: { ownerPid: 4242 } }

type SessionLaunchMethod = 'run' | 'runSquad'

const SESSION_LAUNCH_METHODS: readonly SessionLaunchMethod[] = ['run', 'runSquad']
const SESSION_LAUNCH_PATHS: Record<SessionLaunchMethod, string> = {
  run: 'dsh-agents/api/run',
  runSquad: 'dsh-agents/api/squad/run',
}
const EXPECTED_SESSION_TIMEOUT_MS = 45_000
const DEADLINE_PROBE_INSTANTS_MS = [14_999, 15_000, 30_000, 44_998, 44_999, 45_000, 45_001] as const
const FORTY_FIVE_SECONDS_COPY_RE = /(?:45\s*秒|45s)/

interface DeadlineObservation {
  elapsedMs: number
  signalAborted: boolean
  settled: boolean
  failure?: string
  message?: string
  isApiError?: boolean
}

function matchesOracle(actual: unknown, expected: unknown): boolean {
  return isDeepStrictEqual(actual, expected)
}

function expectedSessionLaunchAt(elapsedMs: number): DeadlineObservation {
  if (elapsedMs < EXPECTED_SESSION_TIMEOUT_MS) return { elapsedMs, signalAborted: false, settled: false }
  return {
    elapsedMs,
    signalAborted: true,
    settled: true,
    failure: 'timeout',
    message: t('error.timeout', { seconds: '45' }),
    isApiError: true,
  }
}

function modelTimeoutAt(elapsedMs: number, timeoutMs: number): DeadlineObservation {
  if (elapsedMs < timeoutMs) return { elapsedMs, signalAborted: false, settled: false }
  return {
    elapsedMs,
    signalAborted: true,
    settled: true,
    failure: 'timeout',
    message: t('error.timeout', { seconds: String(Math.round(timeoutMs / 1_000)) }),
    isApiError: true,
  }
}

function oracleSessionTrace(): DeadlineObservation[] {
  return DEADLINE_PROBE_INSTANTS_MS.map(instant => expectedSessionLaunchAt(instant))
}

function modelTimeoutTrace(timeoutMs: number): DeadlineObservation[] {
  return DEADLINE_PROBE_INSTANTS_MS.map(instant => modelTimeoutAt(instant, timeoutMs))
}

function invokeSessionMethod(transport: ReturnType<typeof createAgentsTransport>, method: SessionLaunchMethod): Promise<unknown> {
  return method === 'run'
    ? transport.run('team-1', 'member-1', 'D79-1 session launch boundary')
    : transport.runSquad({ teamId: 'team-1', goal: 'D79-1 session launch boundary' })
}

async function observeRealSessionDeadline(method: SessionLaunchMethod): Promise<{ trace: DeadlineObservation[]; paths: string[] }> {
  vi.useFakeTimers()
  try {
    const captured: { signal: AbortSignal | undefined } = { signal: undefined }
    const paths: string[] = []
    const pendingFetch = ((input: string, init?: RequestInit) => {
      paths.push(input)
      captured.signal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        const rejectAborted = (): void => { reject(new DOMException('The operation was aborted.', 'AbortError')) }
        if (captured.signal?.aborted === true) rejectAborted()
        else captured.signal?.addEventListener('abort', rejectAborted, { once: true })
      })
    }) as unknown as typeof fetch

    const results: Array<{ failure: string; message: string; isApiError: boolean }> = []
    const settledPromise = invokeSessionMethod(createAgentsTransport(pendingFetch), method).then(
      () => { results.push({ failure: 'resolved', message: '', isApiError: false }) },
      (error: unknown) => {
        results.push({
          failure: error instanceof AgentsApiError ? error.failure : 'other',
          message: error instanceof Error ? error.message : String(error),
          isApiError: error instanceof AgentsApiError,
        })
      },
    )

    const trace: DeadlineObservation[] = []
    let elapsedMs = 0
    for (const instant of DEADLINE_PROBE_INSTANTS_MS) {
      await vi.advanceTimersByTimeAsync(instant - elapsedMs)
      elapsedMs = instant
      await vi.advanceTimersByTimeAsync(0)
      const first = results.at(0)
      const signalAborted = captured.signal?.aborted ?? false
      trace.push(first === undefined
        ? { elapsedMs, signalAborted, settled: false }
        : { elapsedMs, signalAborted, settled: true, failure: first.failure, message: first.message, isApiError: first.isApiError })
    }
    await settledPromise
    return { trace, paths }
  } finally {
    vi.useRealTimers()
  }
}

afterEach(() => { vi.useRealTimers() })

function fetchAnswering(status: number, body: string): typeof fetch {
  return (async () => new Response(body, { status })) as unknown as typeof fetch
}

async function readFailure(fetchImpl: typeof fetch): Promise<{ failure: string; message: string }> {
  try {
    await createAgentsTransport(fetchImpl).state()
  } catch (error) {
    if (!(error instanceof AgentsApiError)) throw error
    return { failure: error.failure, message: error.message }
  }
  throw new Error('the read was expected to fail')
}

describe('agents transport failure classes', () => {
  it('operator sees a missing Host route read as the not-mounted class', async () => {
    // Given a Host that answers the state route with the webserver's bare text
    // When the page reads the state
    const failure = await readFailure(fetchAnswering(404, 'not found'))
    // Then it is the missing-route class with its own copy, not a parse error
    expect(failure.failure).toBe('not-mounted')
    expect(failure.message).toBe(t('error.notMounted'))
  })

  it('operator sees the authentication and same-origin fences named apart', async () => {
    // Given Host answers of 401 and 403
    // When the page reads the state
    const unauthorized = await readFailure(fetchAnswering(401, ''))
    const forbidden = await readFailure(fetchAnswering(403, ''))
    // Then each keeps its own class and sentence
    expect(unauthorized.failure).toBe('unauthorized')
    expect(unauthorized.message).toBe(t('error.unauthorized'))
    expect(forbidden.failure).toBe('forbidden')
    expect(forbidden.message).toBe(t('error.forbidden'))
  })

  it('operator sees an unreadable successful response read as unexpected', async () => {
    // Given a 200 whose body is not JSON
    // When the page reads the state
    const failure = await readFailure(fetchAnswering(200, 'not found'))
    // Then the status is reported in the copy instead of a parse message
    expect(failure.failure).toBe('unexpected')
    expect(failure.message).toBe(t('error.unexpected', { status: '200' }))
  })

  it('operator sees an unreachable Host read as its own class', async () => {
    // Given a fetch that cannot reach the service
    const offline = (async () => { throw new TypeError('network down') }) as unknown as typeof fetch
    // When the page reads the state
    const failure = await readFailure(offline)
    // Then the page can offer the restart hint
    expect(failure.failure).toBe('unreachable')
    expect(failure.message).toBe(t('error.unreachable'))
  })

  it('operator sees the unknown-preset refusal of a run keep its own class', async () => {
    // Given a Host that refuses the run because the pinned preset is absent
    const refusing = fetchAnswering(409, '{"ok":false,"code":"preset-unknown","error":"The pinned preset is not in the registry."}')
    // When the member is started
    try {
      await createAgentsTransport(refusing).run('team-1', 'member-1')
      throw new Error('the run was expected to be refused')
    } catch (error) {
      // Then the card can say what to change instead of showing a status code
      if (!(error instanceof AgentsApiError)) throw error
      expect(error.failure).toBe('unknown-preset')
      expect(error.message).toBe(t('error.unknownPreset'))
    }
  })

  it('operator sees the no-workspace refusal of a run keep its own class', async () => {
    // Given a Host that refuses the run because the pinned workspace is gone
    const refusing = fetchAnswering(409, '{"ok":false,"code":"workspace-unknown","error":"The pinned workspace is not in the registry."}')
    // When the member is started
    try {
      await createAgentsTransport(refusing).run('team-1', 'member-1')
      throw new Error('the run was expected to be refused')
    } catch (error) {
      // Then the copy names the workspace as the thing to fix
      if (!(error instanceof AgentsApiError)) throw error
      expect(error.failure).toBe('no-workspace')
      expect(error.message).toBe(t('error.noWorkspace'))
    }
  })

  it('operator sees a refusal without its own class carry the Host sentence', async () => {
    // Given a Host refusal this page has no class for (the M2 mapping names the
    // ledger, the Lead and the squad apart, so the generic class is proven with
    // a code outside every table)
    const refusing = fetchAnswering(500, '{"ok":false,"code":"internal-error","error":"the dsh-agents host failed to serve this request"}')
    // When the member is started
    try {
      await createAgentsTransport(refusing).run('team-1', 'member-1')
      throw new Error('the run was expected to be refused')
    } catch (error) {
      // Then the generic rejection class still shows the Host's own sentence
      if (!(error instanceof AgentsApiError)) throw error
      expect(error.failure).toBe('rejected')
      expect(error.message).toBe(t('error.rejected', { detail: 'the dsh-agents host failed to serve this request' }))
    }
  })

  it('operator sees the M2 squad-run refusals mapped to their own classes', async () => {
    // Given the Host codes a whole-squad launch adds
    const cases = [
      { code: 'session-create-failed', failure: 'lead-create-failed', copy: t('error.leadCreateFailed') },
      { code: 'session-rename-failed', failure: 'lead-prepare-failed', copy: t('error.leadPrepareFailed') },
      { code: 'team-not-found', failure: 'squad-missing', copy: t('error.squadMissing') },
      { code: 'ledger-owned', failure: 'ledger-unavailable', copy: t('error.ledgerUnavailable') },
    ]
    for (const expected of cases) {
      // When the squad run is refused with that code
      const refusing = fetchAnswering(409, JSON.stringify({ ok: false, code: expected.code, error: 'raw host text' }))
      try {
        await createAgentsTransport(refusing).runSquad({ teamId: 'team-1', goal: 'Ship the review notes' })
        throw new Error('the squad run was expected to be refused')
      } catch (error) {
        // Then the page can say what to fix instead of repeating the Host text
        if (!(error instanceof AgentsApiError)) throw error
        expect(error.failure).toBe(expected.failure)
        expect(error.message).toBe(expected.copy)
      }
    }
  })

  it('operator sees a readable state pass through with no failure at all', async () => {
    // Given a Host that answers the frozen shape
    // When the page reads the state
    const state = await createAgentsTransport(fetchAnswering(200, JSON.stringify(EMPTY_STATE))).state()
    // Then the document is returned as published
    expect(state).toEqual(EMPTY_STATE)
  })

  it('operator sees the browser half address the routes document-relative', async () => {
    // Given a fetch that records where it was sent
    const seen: string[] = []
    const recording = (async (input: string) => { seen.push(input); return new Response(JSON.stringify(EMPTY_STATE), { status: 200 }) }) as unknown as typeof fetch
    // When the page reads the state
    await createAgentsTransport(recording).state()
    // Then the leading slash is dropped, so a sub-path deployment stays inside
    // its entry directory
    expect(seen).toEqual(['dsh-agents/api/state'])
  })

  it('operator waits out a cold model catalog instead of aborting state at fifteen seconds', async () => {
    // Given a state route whose first response is still building the catalog, When thirty seconds pass, Then the request stays alive until its dedicated timeout.
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    const waiting = ((_input: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signal = init?.signal ?? undefined
      signal?.addEventListener('abort', () => { reject(new DOMException('The operation was aborted.', 'AbortError')) })
    })) as unknown as typeof fetch
    const outcome = createAgentsTransport(waiting).state().then(() => undefined, (error: unknown) => error)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(15_000)
    const error = await outcome
    expect(error).toBeInstanceOf(AgentsApiError)
    expect((error as AgentsApiError).failure).toBe('timeout')
    expect((error as AgentsApiError).message).toBe(t('error.timeout', { seconds: '30' }))
  })

  it('operator sees run and runSquad stay unaborted at 44999ms and fail with timeout and 45-second copy at 45000ms (D79-1)', async () => {
    // Given the exhaustive finite domain of session launch methods run and runSquad and the 45-second reference trace
    expect(SESSION_LAUNCH_METHODS).toEqual(['run', 'runSquad'])
    expect(SESSION_LAUNCH_METHODS).toHaveLength(2)
    const expected = oracleSessionTrace()
    const observed = {} as Record<SessionLaunchMethod, { trace: DeadlineObservation[]; paths: string[] }>
    const covered: SessionLaunchMethod[] = []

    // When each public transport method runs one by one with a pending fetch observing its abort signal under fake timers
    for (const method of SESSION_LAUNCH_METHODS) {
      observed[method] = await observeRealSessionDeadline(method)
      covered.push(method)
    }

    // Then 44999ms never aborts, 45000ms settles as timeout with the 45-second copy, and every probe matches the oracle
    expect(covered).toEqual(SESSION_LAUNCH_METHODS)
    expect({
      run: observed.run.trace,
      runSquad: observed.runSquad.trace,
    }).toEqual({ run: expected, runSquad: expected })

    for (const method of SESSION_LAUNCH_METHODS) {
      const methodTrace = observed[method].trace
      expect(observed[method].paths, method).toEqual([SESSION_LAUNCH_PATHS[method]])
      expect(matchesOracle(methodTrace, expected), method).toBe(true)
      expect(methodTrace.find(point => point.elapsedMs === 14_999), method).toEqual({ elapsedMs: 14_999, signalAborted: false, settled: false })

      const beforeDeadline = methodTrace.find(point => point.elapsedMs === 44_999)
      expect(beforeDeadline, method).toEqual({ elapsedMs: 44_999, signalAborted: false, settled: false })

      const atDeadline = methodTrace.find(point => point.elapsedMs === 45_000)
      expect(atDeadline?.signalAborted, method).toBe(true)
      expect(atDeadline?.settled, method).toBe(true)
      expect(atDeadline?.failure, method).toBe('timeout')
      expect(atDeadline?.isApiError, method).toBe(true)
      expect(atDeadline?.message, method).toBe(t('error.timeout', { seconds: '45' }))
      expect(atDeadline?.message, method).toMatch(FORTY_FIVE_SECONDS_COPY_RE)
      expect(atDeadline?.message, method).not.toBe(t('error.timeout', { seconds: '15' }))
    }
  })

  it('operator sees wrong-threshold and wrong-method-mapping mutants rejected by the run and runSquad timeout oracle (D79-1)', () => {
    // Given four faulty timeout models covering wrong thresholds and wrong method-to-timeout mappings beside the oracle
    const expected = oracleSessionTrace()
    const tracesFor = (timeoutFor: (method: SessionLaunchMethod) => number): Record<SessionLaunchMethod, DeadlineObservation[]> => ({
      run: modelTimeoutTrace(timeoutFor('run')),
      runSquad: modelTimeoutTrace(timeoutFor('runSquad')),
    })
    const wrongThreshold15s = (): number => 15_000
    const wrongThreshold44999 = (): number => 44_999
    const runMappedToDefault = (method: SessionLaunchMethod): number => method === 'runSquad' ? 45_000 : 15_000
    const squadMappedToState = (method: SessionLaunchMethod): number => method === 'runSquad' ? 30_000 : 45_000

    // When each model trace is checked against the independent 45-second oracle over the same probe instants
    // Then the correct-threshold control agrees and every faulty model disagrees on the affected method
    expect(matchesOracle(modelTimeoutTrace(EXPECTED_SESSION_TIMEOUT_MS), expected)).toBe(true)

    const threshold15 = tracesFor(wrongThreshold15s)
    expect(matchesOracle(threshold15.run, expected), 'wrong threshold 15000ms rejected on run').toBe(false)
    expect(matchesOracle(threshold15.runSquad, expected), 'wrong threshold 15000ms rejected on runSquad').toBe(false)

    const threshold44999 = tracesFor(wrongThreshold44999)
    expect(matchesOracle(threshold44999.run, expected), 'wrong threshold 44999ms rejected on run').toBe(false)
    expect(matchesOracle(threshold44999.runSquad, expected), 'wrong threshold 44999ms rejected on runSquad').toBe(false)

    const mappingRunDefault = tracesFor(runMappedToDefault)
    expect(matchesOracle(mappingRunDefault.run, expected), 'run mapped to 15000ms while runSquad has 45000ms rejected on run').toBe(false)
    expect(matchesOracle(mappingRunDefault.runSquad, expected), 'runSquad control keeps 45000ms').toBe(true)
    expect(matchesOracle(mappingRunDefault.run, mappingRunDefault.runSquad), 'divergent mapping differs between methods').toBe(false)

    const mappingSquadState = tracesFor(squadMappedToState)
    expect(matchesOracle(mappingSquadState.runSquad, expected), 'runSquad mapped to 30000ms while run has 45000ms rejected on runSquad').toBe(false)
    expect(matchesOracle(mappingSquadState.run, expected), 'run control keeps 45000ms').toBe(true)
  })
})
