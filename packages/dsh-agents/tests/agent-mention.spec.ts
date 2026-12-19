import { describe, expect, it } from 'vitest'
import { AGENT_MENTION_SOURCE, bridgeAgentMention, buildMentionEntries, createAgentMentionSource, createMentionStateCache, filterMentionEntries } from '../src/client/agent-mention.ts'
import { createHarnessWakeStore } from '../src/client/harness-wake.ts'
import { createSessionFaces } from '../src/client/session-faces.ts'
import { t } from '../src/client/locales.ts'
import { fakeTransport, harnessAdapterOf, harnessOf, memberOf, runOf, stateOf, teamOf } from './agents-fixtures.ts'
import type { ClientSessionContext, CommandClaim, InputTriggerPick, InputTriggerSource, PickOutcome } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { AgentsStateView, RunRecord } from '../src/protocol.ts'

function mentionState(overrides: Partial<AgentsStateView> = {}): AgentsStateView {
  return {
    ...stateOf([
      teamOf({ id: 'team-1', name: '协作反馈', members: [memberOf({ id: 'm-1', name: '寻冬', preset: 'xundong', brief: '调研' })] }),
      teamOf({ id: 'team-2', name: '评审', members: [memberOf({ id: 'm-2', name: 'Reviewer', harness: 'codex-cli', preset: undefined, permission: undefined, model: undefined })] }),
    ]),
    harnesses: [
      harnessOf({ id: 'codex-cli', name: 'Codex CLI', adapter: 'codex' }),
      harnessOf({ id: 'claude', name: 'Claude', adapter: 'claude-code' }),
      harnessOf({ id: 'off', name: 'Off', adapter: 'codex', enabled: false }),
    ],
    harnessAdapters: [
      harnessAdapterOf({ id: 'codex', label: 'Codex CLI' }),
      harnessAdapterOf({ id: 'claude-code', label: 'Claude Code' }),
    ],
    ...overrides,
  }
}

function claimOf(outcome: PickOutcome): CommandClaim {
  if (outcome === undefined || outcome === 'handled' || !('claim' in outcome)) throw new Error('expected a claim outcome')
  return outcome.claim
}

function sessionOf(sessionId = 'session-1'): ClientSessionContext {
  return { sessionId } as unknown as ClientSessionContext
}

async function matchClaimOf(source: InputTriggerSource, token: string): Promise<CommandClaim | undefined> {
  if (source.matchClaim === undefined) throw new Error('source has no matchClaim')
  return await source.matchClaim(sessionOf(), token, new AbortController().signal)
}

function matchSpaceOf(source: InputTriggerSource, token: string): PickOutcome {
  if (source.matchSpace === undefined) throw new Error('source has no matchSpace')
  return source.matchSpace(sessionOf(), token)
}

function pickOf(candidate: InputTriggerPick['candidate'], overrides: Partial<InputTriggerPick> = {}): InputTriggerPick {
  return {
    candidate,
    session: sessionOf(),
    position: 'leading',
    via: 'menu',
    action: 'pick',
    span: { start: 0, end: candidate.name.length + 1, draftRev: 0 },
    ...overrides,
  }
}

describe('agent mention entries', () => {
  it('operator sees every squad member and every enabled harness profile with a runtime label', () => {
    // Given a state with DSH and harness members plus enabled and disabled harnesses, When entries are built, Then each member and enabled harness is listed.
    const entries = buildMentionEntries(mentionState())
    expect(entries.map(entry => entry.handle)).toEqual(['寻冬', 'Reviewer', 'Codex CLI', 'Claude'])
    expect(entries[0]).toMatchObject({ kind: 'member', name: '寻冬', teamName: '协作反馈', runtime: 'DSH · xundong' })
    expect(entries[1]).toMatchObject({ kind: 'member', name: 'Reviewer', harnessId: 'codex-cli', runtime: 'Codex CLI · Codex CLI' })
    expect(entries[2]).toMatchObject({ kind: 'harness', name: 'Codex CLI', harnessId: 'codex-cli', runtime: 'Harness · Codex CLI' })
    expect(entries[3]).toMatchObject({ kind: 'harness', name: 'Claude', harnessId: 'claude', runtime: 'Harness · Claude Code' })
  })

  it('operator gets disambiguated handles when member names collide across squads or with a harness', () => {
    // Given two squads sharing a member name and a harness with that same name, When entries are built, Then each handle stays unique and readable.
    const state = mentionState({
      teams: [
        teamOf({ id: 'team-1', name: 'Alpha', members: [memberOf({ id: 'm-1', name: 'Scout' })] }),
        teamOf({ id: 'team-2', name: 'Beta', members: [memberOf({ id: 'm-2', name: 'Scout' })] }),
      ],
      harnesses: [harnessOf({ id: 'scout', name: 'Scout', adapter: 'codex' }), harnessOf({ id: 'codex-cli', name: 'Codex CLI', adapter: 'codex' })],
    })
    expect(buildMentionEntries(state).map(entry => entry.handle)).toEqual(['Alpha/Scout', 'Beta/Scout', 'Scout (Harness)', 'Codex CLI'])
  })

  it('operator filters mentions by handle, name, squad and runtime and ranks exact matches first', () => {
    // Given the mention entries, When the user types a query, Then exact and prefix matches rank above substring and runtime matches.
    const entries = buildMentionEntries(mentionState())
    expect(filterMentionEntries(entries, '寻').map(entry => entry.handle)).toEqual(['寻冬'])
    expect(filterMentionEntries(entries, 'codex').map(entry => entry.handle)).toEqual(['Codex CLI', 'Reviewer'])
    expect(filterMentionEntries(entries, 'claude').map(entry => entry.handle)).toEqual(['Claude'])
    expect(filterMentionEntries(entries, '')).toHaveLength(4)
  })
})

describe('agent mention source', () => {
  it('operator picks a DSH member from @ and the claim wakes it with the task in the current session and opens the new session', async () => {
    // Given a ready cache and a transport that starts the member run, When the operator picks a leading @ member and submits a task, Then the run carries the task and parent session.
    const cache = createMentionStateCache()
    const state = mentionState()
    cache.set(state)
    const runRecord: RunRecord = runOf({ id: 'run-9', teamId: 'team-1', memberId: 'm-1', sessionId: 'member-session-9' })
    const transport = fakeTransport({ run: async () => runRecord })
    const faces = createSessionFaces()
    const opened: string[] = []
    faces.offerOpener((sessionId: string) => { opened.push(sessionId) })
    const wake = createHarnessWakeStore()
    const source = createAgentMentionSource({ transport, faces, cache, wake })
    const candidates = await source.candidates(sessionOf(), { query: '寻', position: 'leading', drilled: false, signal: new AbortController().signal })
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({ name: '寻冬', label: '寻冬', section: t('mention.section') })
    const claim = claimOf(source.onPick(pickOf(candidates[0]!)))
    expect(claim.token).toBe('@寻冬 ')
    expect(claim.hint).toBe(t('mention.hint'))
    const outcome = await claim.submit('调研一下', {} as never, [])
    expect(outcome).toEqual({ kind: 'success', text: t('mention.started', { name: '寻冬', session: 'member-session-9' }) })
    expect(transport.runRequests).toEqual([{ teamId: 'team-1', memberId: 'm-1', firstMessage: '调研一下', parentSessionId: 'session-1' }])
    expect(opened).toEqual(['member-session-9'])
    expect(wake.getSnapshot()).toBeUndefined()
  })

  it('operator picks a harness-bound member and the claim reports the harness run without opening a session', async () => {
    // Given a squad member bound to a harness, When the claim submits, Then the run carries the parent session and returns the harness notice.
    const cache = createMentionStateCache()
    cache.set(mentionState())
    const harnessRun = runOf({ id: 'run-10', teamId: 'team-2', memberId: 'm-2', sessionId: undefined, harness: 'codex-cli' })
    const transport = fakeTransport({ run: async () => harnessRun })
    const faces = createSessionFaces()
    const opened: string[] = []
    faces.offerOpener((sessionId: string) => { opened.push(sessionId) })
    const wake = createHarnessWakeStore()
    const source = createAgentMentionSource({ transport, faces, cache, wake })
    const candidates = await source.candidates(sessionOf(), { query: 'Reviewer', position: 'leading', drilled: false, signal: new AbortController().signal })
    const claim = claimOf(source.onPick(pickOf(candidates[0]!)))
    const outcome = await claim.submit('检查补丁', {} as never, [])
    expect(outcome).toEqual({ kind: 'success', text: t('mention.harnessStarted', { name: 'Reviewer', harness: 'Codex CLI' }) })
    expect(transport.runRequests).toEqual([{ teamId: 'team-2', memberId: 'm-2', firstMessage: '检查补丁', parentSessionId: 'session-1' }])
    expect(opened).toEqual([])
    expect(wake.getSnapshot()).toEqual({ key: 'run:run-10', profileName: 'Codex CLI', query: { runId: 'run-10' } })
  })

  it('operator wakes an enabled harness profile directly and gets a refusal when no task is typed', async () => {
    // Given a configured harness profile, When picked from @, Then a task wakes it under the parent session and an empty task is refused locally.
    const cache = createMentionStateCache()
    cache.set(mentionState())
    const transport = fakeTransport({ harnessRun: async () => ({ id: 'live-wake' }) })
    const faces = createSessionFaces()
    const wake = createHarnessWakeStore()
    const source = createAgentMentionSource({ transport, faces, cache, wake })
    const candidates = await source.candidates(sessionOf(), { query: 'Claude', position: 'leading', drilled: false, signal: new AbortController().signal })
    const claim = claimOf(source.onPick(pickOf(candidates[0]!)))
    expect(await claim.submit('   ', {} as never, [])).toEqual({ kind: 'error', text: t('mention.harnessNeedsTask') })
    expect(await claim.submit('检查测试', {} as never, [])).toEqual({ kind: 'success', text: t('mention.harnessStarted', { name: 'Claude', harness: 'Harness · Claude Code' }) })
    expect(transport.harnessRunRequests).toEqual([{ harnessId: 'claude', firstMessage: '检查测试', parentSessionId: 'session-1' }])
    expect(wake.getSnapshot()).toEqual({ key: 'harness:live-wake', profileName: 'Claude', query: { id: 'live-wake' } })
  })

  it('operator gets an error notice and no wake when the claim carries attachments or the host refuses', async () => {
    // Given attachments or a refusing host, When the claim submits, Then it returns an error text and never calls the run.
    const cache = createMentionStateCache()
    cache.set(mentionState())
    const transport = fakeTransport({ run: async () => { throw new Error('nope') } })
    const source = createAgentMentionSource({ transport, faces: createSessionFaces(), cache })
    const candidates = await source.candidates(sessionOf(), { query: '寻冬', position: 'leading', drilled: false, signal: new AbortController().signal })
    const claim = claimOf(source.onPick(pickOf(candidates[0]!)))
    const attachmentOutcome = await claim.submit('go', {} as never, [{ type: 'file', receiptId: 'r-1' }])
    expect(attachmentOutcome).toMatchObject({ kind: 'error', text: t('mention.attachmentsUnsupported') })
    expect(transport.runRequests).toEqual([])
    const failed = await claim.submit('go', {} as never, [])
    expect(failed.kind).toBe('error')
    expect(transport.runRequests).toHaveLength(1)
  })

  it('operator inserts plain mention text when picking inline instead of claiming the whole draft', async () => {
    // Given an inline @ token, When a member is picked, Then the pick inserts plain @handle text and applies no claim.
    const cache = createMentionStateCache()
    cache.set(mentionState())
    const source = createAgentMentionSource({ transport: fakeTransport({}), faces: createSessionFaces(), cache })
    const candidates = await source.candidates(sessionOf(), { query: '寻冬', position: 'inline', drilled: false, signal: new AbortController().signal })
    const outcome = source.onPick(pickOf(candidates[0]!, { position: 'inline' }))
    expect(outcome).toEqual({ text: '@寻冬 ' })
  })

  it('operator typing @name and space claims the member, and a restored persisted chip resolves the same claim', async () => {
    // Given a hot cache, When the user types @name and space or restores a persisted chip, Then the same claim resolves.
    const cache = createMentionStateCache()
    cache.set(mentionState())
    const source = createAgentMentionSource({ transport: fakeTransport({}), faces: createSessionFaces(), cache })
    const spaced = claimOf(matchSpaceOf(source, '@寻冬'))
    expect(spaced.token).toBe('@寻冬 ')
    const restored = await matchClaimOf(source, '@寻冬')
    expect(restored?.token).toBe('@寻冬 ')
    expect(matchSpaceOf(source, '@ghost')).toBeUndefined()
    expect(await matchClaimOf(source, '@ghost')).toBeUndefined()
  })

  it('operator opens the @ menu before any page poll and the source fetches state once', async () => {
    // Given no cached state, When candidates are requested, Then the source fetches state, caches it and serves candidates.
    const cache = createMentionStateCache()
    const transport = fakeTransport({ state: async () => mentionState() })
    const source = createAgentMentionSource({ transport, faces: createSessionFaces(), cache })
    const first = await source.candidates(sessionOf(), { query: '', position: 'leading', drilled: false, signal: new AbortController().signal })
    const second = await source.candidates(sessionOf(), { query: 'Claude', position: 'leading', drilled: false, signal: new AbortController().signal })
    expect(first).toHaveLength(4)
    expect(second).toHaveLength(1)
    expect(transport.reads).toBe(1)
  })
})

describe('agent mention wiring', () => {
  it('operator registers the @ source through inputTriggers when the service appears and releases it on dispose', () => {
    // Given a context that exposes inputTriggers via inject, When the mention bridge wires up, Then the source registers and dispose releases it.
    const registered: unknown[] = []
    let disposed = 0
    let forkDisposed = 0
    const service = {
      registerSource(source: unknown) {
        registered.push(source)
        return () => { disposed += 1 }
      },
      sessionOf() { throw new Error('unused') },
    }
    const scopeCleanups: Array<() => void> = []
    const ctx = {
      inject(deps: readonly string[], callback: (scope: unknown) => void) {
        expect(deps).toEqual(['inputTriggers'])
        callback({
          get: (name: string) => (name === 'inputTriggers' ? service : undefined),
          effect: (fn: () => () => void) => { scopeCleanups.push(fn()) },
        })
        return {
          dispose() {
            forkDisposed += 1
            for (const cleanup of scopeCleanups.splice(0)) cleanup()
          },
        }
      },
    }
    const dispose = bridgeAgentMention(ctx as never, fakeTransport({}), createSessionFaces(), createMentionStateCache())
    expect(registered).toHaveLength(1)
    expect(registered[0]).toMatchObject({ trigger: '@', name: AGENT_MENTION_SOURCE, order: -1 })
    dispose()
    expect(disposed).toBe(1)
    expect(forkDisposed).toBe(1)
  })
})
