import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PREDICTION_FEEDBACK_STORAGE_KEY,
  PREDICTION_STORAGE_KEY,
  PredictionFeedbackStore,
} from '../src/client/prediction-storage.ts'
import {
  PREDICTION_CLIENT_ROUTE,
  PREDICTION_CLIENT_TIMEOUT_MS,
  PREDICTION_MODEL_CLIENT_ROUTE,
  PREDICTION_MAX_AUTO_RETRIES,
  PREDICTION_RETRY_DELAY_MS,
  PREDICTION_SLOT_ID,
  PREDICTION_TIMEOUT_MS,
  type PredictionTiming,
} from '../src/core/prediction.ts'
import {
  PredictionClientController,
  hasRunningPredictionDescendant,
  PredictionModelCatalogStore,
  installPredictionClient,
  type PredictionSessionListSnapshot,
  type PredictionSessionListStore,
  type PredictionInputActionsLike,
  type PredictionInputFacts,
  type PredictionClientOptions,
  type TokenSpanLike,
} from '../src/client/prediction.ts'
import type {
  PredictionJobRosterLike,
  PredictionJobRosterSnapshot,
} from '../src/client/prediction-jobs.ts'

interface FakeEditorState {
  draft: string
  draftRev: number
  phase: string
  attachmentIds: string[]
  chipTokens: string[]
  insertForceFalse: boolean
  submitForceThrow: boolean
}

function makeFakeActions(initial: Partial<FakeEditorState> = {}) {
  const state: FakeEditorState = {
    draft: '',
    draftRev: 5,
    phase: 'plain',
    attachmentIds: ['file-1'],
    chipTokens: [],
    insertForceFalse: false,
    submitForceThrow: false,
    ...initial,
  }
  const insertCalls: { text: string; span: TokenSpanLike }[] = []
  const setDraftCalls: string[] = []
  const submitCalls: string[] = []
  const actions: PredictionInputActionsLike & { setDraft(t: string): void; submit(): void } = {
    captureInsertion(): TokenSpanLike {
      return { start: 0, end: 0, draftRev: state.draftRev }
    },
    insertText(text: string, span: TokenSpanLike): boolean {
      insertCalls.push({ text, span: { ...span } })
      if (state.phase === 'adjudicating' || state.phase === 'submitting' || state.phase === 'sending') return false
      if (span.draftRev !== state.draftRev) return false
      if (state.insertForceFalse) return false
      state.draft = text
      state.draftRev += 1
      return true
    },
    setDraft(text: string): void {
      setDraftCalls.push(text)
      state.draft = text
      state.draftRev += 1
      state.attachmentIds = []
      state.chipTokens = []
    },
    submit(): void {
      if (state.submitForceThrow) throw new Error('submit failed synchronously')
      submitCalls.push(state.draft)
      state.draft = ''
      state.draftRev += 1
    },
  }
  return { actions, state, insertCalls, setDraftCalls, submitCalls }
}

interface FetchCallRecord {
  url: string
  init: RequestInit
  body: { sessionId?: string; draftRev?: number; limit?: number; feedback?: { adopted: string[]; dismissed: string[] } }
  signal: AbortSignal | undefined
}

function okResponse(candidates: readonly string[]) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({ ok: true, candidates }),
  } as unknown as Response
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 40; i += 1) await Promise.resolve()
}

function facts(overrides: Partial<PredictionInputFacts> = {}): PredictionInputFacts {
  return {
    sessionId: 's1',
    running: false,
    blank: false,
    removed: false,
    awaitingFirstTurn: false,
    subagentMode: null,
    canPrompt: true,
    draft: '',
    draftRev: 5,
    phase: 'plain',
    turn: 1,
    seq: 10,
    turnClosed: true,
    turnEndReason: 'completed',
    closingTextPresent: true,
    sessionModel: 'deepseek/deepseek-chat',
    ...overrides,
  }
}

interface HarnessConfig {
  promptPrediction: boolean
  predictionCandidates: number
  predictionModel?: string
  predictionHistoryReference?: boolean
  predictionTiming?: PredictionTiming
}

function makeHarness(options: {
  config?: HarnessConfig
  extraOptions?: Omit<PredictionClientOptions, 'fetchImpl'>
} = {}) {
  let config: HarnessConfig = options.config ?? { promptPrediction: true, predictionCandidates: 3 }
  const fetchCalls: FetchCallRecord[] = []
  let respond: (record: FetchCallRecord) => Promise<Response> = () =>
    Promise.resolve(okResponse(['补充单元测试', '运行测试验证', '总结本次改动']))
  const fetchImpl = ((url: string, init: RequestInit = {}) => {
    const signal = init.signal ?? undefined
    const body = JSON.parse(String(init.body ?? '{}')) as FetchCallRecord['body']
    const record: FetchCallRecord = { url, init, body, signal }
    fetchCalls.push(record)
    return respond(record)
  }) as unknown as typeof fetch
  const controller = new PredictionClientController(
    { locale: { getLocale: () => ({ active: 'zh' }) } } as unknown as Context,
    () => config,
    { isLiangShenSession: () => true, ...options.extraOptions, fetchImpl },
  )
  return {
    controller,
    fetchCalls,
    respond(fn: (record: FetchCallRecord) => Promise<Response>) { respond = fn },
    setConfig(next: HarnessConfig) { config = next },
  }
}

async function showLatest(h: ReturnType<typeof makeHarness>, fake: ReturnType<typeof makeFakeActions>, turn = 1, seq = 10, sessionId = 's1') {
  h.controller.observe(facts({ sessionId, turn, seq }), fake.actions, 'obs-' + sessionId + '-' + String(turn))
  await flushMicrotasks()
}

function keyEvent(
  key: string,
  init: Partial<{ code: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; isComposing: boolean; keyCode: number }> = {},
) {
  const record = { prevented: 0, stopped: 0 }
  const event = {
    key,
    code: key,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefault() { record.prevented += 1 },
    stopPropagation() { record.stopped += 1 },
    ...init,
  }
  return { event, record }
}

afterEach(() => {
  vi.useRealTimers()
})

function makeMemoryStorage(initial?: string) {
  const map = new Map<string, string>()
  if (initial !== undefined) map.set(PREDICTION_STORAGE_KEY, initial)
  const storage = {
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => { map.set(key, String(value)) },
    removeItem: (key: string) => { map.delete(key) },
  }
  return { storage, map }
}

async function observePersisted(h: ReturnType<typeof makeHarness>, fake: ReturnType<typeof makeFakeActions>, overrides: Partial<PredictionInputFacts> = {}, observerId = 'obs-persist'): Promise<void> {
  h.controller.observe(facts({ draftRev: fake.state.draftRev, ...overrides }), fake.actions, observerId)
  await flushMicrotasks()
}

function diskRecordOf(backing: ReturnType<typeof makeMemoryStorage>, sessionId: string) {
  const raw = backing.map.get(PREDICTION_STORAGE_KEY)
  if (raw === undefined) return undefined
  const parsed = JSON.parse(raw) as { entries?: Record<string, { candidates?: string[]; visible?: boolean; dismissed?: boolean; consumed?: boolean; signature?: string; effectiveRoute?: string; turn?: number; seq?: number }> }
  return parsed.entries?.[sessionId]
}

describe('liangshen client prediction controller', () => {
  it('user requests for latest completed turn only, deduplicates per turn and seq, and never auto-sends on response', async () => {
    // Given: a LiangShen session with a completed turn 1 already settled and a fake transport
    const h = makeHarness()
    const fake = makeFakeActions()
    // When: turn 1 is observed without any local running transition, then an older tail and a newer turn 2 arrive
    await showLatest(h, fake, 1, 10)
    const afterFirst = { calls: h.fetchCalls.length, visible: h.controller.getSnapshot().visible }
    h.controller.observe(facts({ turn: 0, seq: 4 }), fake.actions, 'older-tail')
    await flushMicrotasks()
    const afterOlderTail = h.fetchCalls.length
    await showLatest(h, fake, 2, 22)
    await showLatest(h, fake, 2, 22)
    // Then: one request per distinct latest turn and seq, older turn never re-triggers, and responses never insert or submit
    expect(afterFirst).toEqual({ calls: 1, visible: true })
    expect(afterOlderTail).toBe(1)
    expect(h.fetchCalls).toHaveLength(2)
    expect(h.fetchCalls[0]?.url).toBe(PREDICTION_CLIENT_ROUTE)
    expect(h.fetchCalls[0]?.init.method).toBe('POST')
    expect(h.fetchCalls[0]?.init.credentials).toBe('same-origin')
    expect(h.fetchCalls[0]?.body).toEqual({ sessionId: 's1', draftRev: 5, limit: 3 })
    expect(h.controller.getSnapshot()).toMatchObject({
      visible: true,
      sessionId: 's1',
      candidates: ['补充单元测试', '运行测试验证', '总结本次改动'],
      activeIndex: 0,
      draftRev: 5,
      turn: 2,
      seq: 22,
    })
    expect(fake.insertCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
    expect(fake.state.draft).toBe('')
  })

  it('user never requests for running, non-closed turn, non-empty draft, busy phase, blank, removed or read-only states', async () => {
    // Given: state combinations observed on the latest turn tail including non-completed end reasons and textless closing
    const variants: Partial<PredictionInputFacts>[] = [
      { running: true },
      { turnClosed: false },
      { draft: 'draft text' },
      { phase: 'submitting' },
      { phase: 'adjudicating' },
      { phase: 'sending' },
      { phase: 'claimed' },
      { blank: true },
      { removed: true },
      { awaitingFirstTurn: true },
      { agentPreset: 'standard' },
      { subagentMode: 'one-shot' },
      { subagentMode: 'unknown' },
      { subagentMode: 'continuable', canPrompt: false },
      { turnEndReason: 'aborted' },
      { turnEndReason: 'error' },
      { turnEndReason: 'blocked' },
      { turnEndReason: 'interrupted' },
      { turnEndReason: 'max-tokens' },
      { closingTextPresent: false },
      { subagentMode: 'continuable', canPrompt: true },
    ]
    const counts: number[] = []
    // When: each variant is observed repeatedly
    for (const variant of variants) {
      const h = makeHarness()
      const { actions } = makeFakeActions()
      h.controller.observe(facts(variant), actions)
      h.controller.observe(facts(variant), actions)
      await flushMicrotasks()
      counts.push(h.fetchCalls.length)
      h.controller.dispose()
    }
    // Then: only the continuable writable subagent turn tail requests
    expect(counts).toEqual(variants.map((_, index) => (index === variants.length - 1 ? 1 : 0)))
  })

  it('user never requests or sends predictions outside the LiangShen preset', async () => {
    // Given: an enabled controller whose current session resolves to another preset
    const h = makeHarness({ extraOptions: { isLiangShenSession: () => false } })
    const fake = makeFakeActions()
    // When: latest completed turn tail is observed and adoption is attempted
    await showLatest(h, fake, 1, 10)
    // Then: no request, visible candidate, insertion, or submit occurs
    expect(h.fetchCalls).toHaveLength(0)
    expect(h.controller.getSnapshot().visible).toBe(false)
    expect(h.controller.adopt()).toBe(false)
    expect(fake.state.draft).toBe('')
    expect(fake.submitCalls).toEqual([])
  })

  it('user honors promptPrediction off and discards an in-flight response when disabled mid-flight', async () => {
    // Given: prediction disabled in live settings and then enabled for one latest turn
    const h = makeHarness({ config: { promptPrediction: false, predictionCandidates: 3 } })
    const { actions } = makeFakeActions()
    await showLatest(h, makeFakeActions(), 1, 10)
    const disabledCalls = h.fetchCalls.length

    const pendingResponse = Promise.withResolvers<Response>()
    h.respond(() => pendingResponse.promise)
    // When: prediction is enabled for turn 2 and then disabled again while its request is in flight
    h.setConfig({ promptPrediction: true, predictionCandidates: 3 })
    await showLatest(h, makeFakeActions(), 2, 20)
    const inflightCalls = h.fetchCalls.length
    h.setConfig({ promptPrediction: false, predictionCandidates: 3 })
    h.controller.observe(facts({ turn: 2, seq: 20 }), actions)
    const abortedOnDisable = h.fetchCalls[0]?.signal?.aborted
    pendingResponse.resolve(okResponse(['不应显示的旧候选']))
    await flushMicrotasks()

    const hRace = makeHarness({ config: { promptPrediction: true, predictionCandidates: 3 } })
    const pendingRace = Promise.withResolvers<Response>()
    hRace.respond(() => pendingRace.promise)
    await showLatest(hRace, makeFakeActions(), 1, 10)
    hRace.setConfig({ promptPrediction: false, predictionCandidates: 3 })
    pendingRace.resolve(okResponse(['被动丢弃的迟到候选']))
    await flushMicrotasks()
    // Then: nothing becomes visible and active disable aborted the in-flight signal
    expect(disabledCalls).toBe(0)
    expect(inflightCalls).toBe(1)
    expect(abortedOnDisable).toBe(true)
    expect(h.controller.getSnapshot().visible).toBe(false)
    expect(hRace.controller.getSnapshot().visible).toBe(false)
  })

  it('user caps candidates at the configured count and hard maximum three even when host returns more', async () => {
    // Given: a host response carrying six candidates and two configs
    const six = ['候选一指令', '候选二指令', '候选三指令', '候选四指令', '候选五指令', '候选六指令']
    const hThree = makeHarness()
    hThree.respond(() => Promise.resolve(okResponse(six)))
    const hTwo = makeHarness({ config: { promptPrediction: true, predictionCandidates: 2 } })
    hTwo.respond(() => Promise.resolve(okResponse(six)))
    const f1 = makeFakeActions()
    const f2 = makeFakeActions()
    // When: both latest turns complete and receive responses
    await showLatest(hThree, f1, 1, 10)
    await showLatest(hTwo, f2, 1, 10)
    // Then: lists are capped to 3 and 2, request body carries configured limit, and nothing auto-sends
    expect(hThree.controller.getSnapshot().candidates).toEqual(six.slice(0, 3))
    expect(hTwo.controller.getSnapshot().candidates).toEqual(six.slice(0, 2))
    expect(hTwo.fetchCalls[0]?.body.limit).toBe(2)
    expect(f1.submitCalls).toEqual([])
    expect(f2.submitCalls).toEqual([])
  })

  it('user explicit candidate click sends once via insertText CAS and submit and immediately collapses', async () => {
    // Given: visible predictions for turn 1 above an empty draft with an attachment chip
    const h = makeHarness()
    const fake = makeFakeActions({ attachmentIds: ['file-chip-1'], chipTokens: ['chip-token'] })
    await showLatest(h, fake, 1, 10)
    // When: user clicks candidate 1 twice rapidly and observes the same turn again
    const firstAdopt = h.controller.adopt(1, { turn: 1, seq: 10 })
    const secondAdopt = h.controller.adopt(1, { turn: 1, seq: 10 })
    h.controller.observe(facts({ turn: 1, seq: 10 }), fake.actions, 'obs-s1-1')
    await flushMicrotasks()
    // Then: exactly one CAS insert and one submit happened, never setDraft, and re-observe cannot reopen this turn
    expect(firstAdopt).toBe(true)
    expect(secondAdopt).toBe(false)
    expect(fake.insertCalls).toEqual([{
      text: '运行测试验证',
      span: { start: 0, end: 0, draftRev: 5 },
    }])
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.submitCalls).toEqual(['运行测试验证'])
    expect(fake.state.draft).toBe('')
    expect(fake.state.attachmentIds).toEqual(['file-chip-1'])
    expect(h.controller.getSnapshot().visible).toBe(false)
    expect(h.fetchCalls).toHaveLength(1)
  })

  it('user click from an older turn tail ref is a pure no-op that leaves current suggestions untouched', async () => {
    // Given: turn 2 suggestions are visible and an old turn 1 tail still has a stale handler reference
    const h = makeHarness()
    const fake = makeFakeActions()
    await showLatest(h, fake, 1, 10)
    await showLatest(h, fake, 2, 20)
    // When: the stale turn 1 button calls adopt with its old turn/seq ref
    const staleClick = h.controller.adopt(0, { turn: 1, seq: 10 })
    // Then: nothing inserts or submits and turn 2 suggestions remain visible
    expect(staleClick).toBe(false)
    expect(fake.insertCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
    expect(h.controller.getSnapshot().visible).toBe(true)
    expect(h.controller.getSnapshot().turn).toBe(2)
  })

  it('user discards send when user typed before clicking, including before React re-observes', async () => {
    // Given: visible predictions for draftRev 5 and two editor states where user typed first
    const hObserved = makeHarness()
    const fObserved = makeFakeActions()
    await showLatest(hObserved, fObserved, 1, 10)
    fObserved.state.draft = '我已经在输入'
    fObserved.state.draftRev = 6
    hObserved.controller.observe(facts({ draft: '我已经在输入', draftRev: 6 }), fObserved.actions, 'obs-s1-1')
    const afterObservedAdopt = hObserved.controller.adopt()

    const hRace = makeHarness()
    const fRace = makeFakeActions()
    await showLatest(hRace, fRace, 1, 10)
    fRace.state.draft = '抢先输入'
    fRace.state.draftRev = 6
    // When: user clicks before the next observe effect runs
    const raceAdopt = hRace.controller.adopt()
    // Then: neither path overwrites the user draft or submits
    expect(afterObservedAdopt).toBe(false)
    expect(raceAdopt).toBe(false)
    expect(fObserved.state.draft).toBe('我已经在输入')
    expect(fRace.state.draft).toBe('抢先输入')
    expect(fRace.insertCalls).toHaveLength(0)
    expect(fRace.setDraftCalls).toEqual([])
    expect(fRace.submitCalls).toEqual([])
    expect(hRace.controller.getSnapshot().visible).toBe(false)
  })

  it('user discards send when insertion CAS refuses or session starts running before click', async () => {
    // Given: two visible predictions controllers, one with CAS refusal and one starting a new turn
    const hCas = makeHarness()
    const fCas = makeFakeActions()
    await showLatest(hCas, fCas, 1, 10)
    fCas.state.insertForceFalse = true
    const hRun = makeHarness()
    const fRun = makeFakeActions()
    await showLatest(hRun, fRun, 1, 10)
    hRun.controller.observe(facts({ turn: 1, seq: 10, running: true }), fRun.actions, 'obs-s1-1')
    // When: adoption is attempted after CAS failure or while session is running
    const casResult = hCas.controller.adopt(0)
    const runningResult = hRun.controller.adopt(0)
    // Then: both refuse, neither submits, and draft stays empty
    expect(casResult).toBe(false)
    expect(fCas.insertCalls).toHaveLength(1)
    expect(fCas.submitCalls).toEqual([])
    expect(runningResult).toBe(false)
    expect(fRun.insertCalls).toEqual([])
    expect(fRun.submitCalls).toEqual([])
    expect(hCas.controller.getSnapshot().visible).toBe(false)
    expect(hRun.controller.getSnapshot().visible).toBe(false)
  })

  it('user discards a stale response when draftRev changed in place before re-observe', async () => {
    // Given: an in-flight request for draftRev 5 and a user who typed and deleted back to empty (draftRev advanced)
    const h = makeHarness()
    const fake = makeFakeActions()
    const deferred = Promise.withResolvers<Response>()
    h.respond(() => deferred.promise)
    h.controller.observe(facts({ turn: 1, seq: 10 }), fake.actions, 'obs-1')
    fake.state.draftRev = 7
    fake.state.draft = ''
    // When: the old response arrives before React re-observed the new draftRev
    deferred.resolve(okResponse(['过期候选指令']))
    await flushMicrotasks()
    // Then: CAS revision comparison drops it and keeps the menu hidden without sending
    expect(h.controller.getSnapshot().visible).toBe(false)
    expect(h.controller.getSnapshot().candidates).toEqual([])
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
  })

  it('user aborts in-flight work on running, draft, or last detach while ignoring partial tail unmounts', async () => {
    // Given: four in-flight requests on sessions A, B, C, D where D has two mounted tail observers
    const h = makeHarness()
    const pending = Array.from({ length: 4 }, () => Promise.withResolvers<Response>())
    let callIndex = 0
    h.respond(() => pending[callIndex++]!.promise)
    const a1 = makeFakeActions().actions
    const a2 = makeFakeActions().actions
    const a3 = makeFakeActions().actions
    const a4 = makeFakeActions().actions
    h.controller.observe(facts({ sessionId: 'A' }), a1, 'A1')
    h.controller.observe(facts({ sessionId: 'B' }), a2, 'B1')
    h.controller.observe(facts({ sessionId: 'C' }), a3, 'C1')
    h.controller.observe(facts({ sessionId: 'D' }), a4, 'D-old')
    h.controller.observe(facts({ sessionId: 'D' }), a4, 'D-latest')
    // When: A starts running, B draft grows, C detaches, D loses one of two observers and then the last one
    h.controller.observe(facts({ sessionId: 'A', running: true }), a1, 'A1')
    h.controller.observe(facts({ sessionId: 'B', draft: '用户输入了', draftRev: 6 }), a2, 'B1')
    h.controller.detach('C', 'C1')
    h.controller.detach('D', 'D-old')
    const dSignalAfterPartialDetach = h.fetchCalls[3]?.signal?.aborted
    h.controller.detach('D', 'D-latest')
    for (const item of pending) item.resolve(okResponse(['迟到响应内容']))
    await flushMicrotasks()
    // Then: partial D detach kept D alive while full invalidations aborted A, B, C, D and nothing displays
    expect(h.fetchCalls).toHaveLength(4)
    expect(dSignalAfterPartialDetach).toBe(false)
    expect(h.fetchCalls.every(call => call.signal?.aborted === true)).toBe(true)
    expect(h.controller.getSnapshot().visible).toBe(false)
    expect(h.controller.getSnapshot().candidates).toEqual([])
  })

  it('user suppresses superseded turn responses so an older slow turn cannot overwrite the newer latest turn', async () => {
    // Given: turn 1 request hangs while turn 2 completes and resolves first
    const h = makeHarness()
    const slow = Promise.withResolvers<Response>()
    const fast = Promise.withResolvers<Response>()
    let calls = 0
    h.respond(() => (calls++ === 0 ? slow.promise : fast.promise))
    const fake = makeFakeActions()
    h.controller.observe(facts({ turn: 1, seq: 10 }), fake.actions, 'turn-1')
    h.controller.observe(facts({ turn: 2, seq: 20 }), fake.actions, 'turn-2')
    fast.resolve(okResponse(['新一轮的建议']))
    await flushMicrotasks()
    // When: the stale turn-1 response finally resolves
    slow.resolve(okResponse(['上一轮的迟到建议']))
    await flushMicrotasks()
    // Then: the turn-1 signal aborted and turn-2 candidates remain visible
    expect(h.fetchCalls[0]?.signal?.aborted).toBe(true)
    expect(h.controller.getSnapshot().turn).toBe(2)
    expect(h.controller.getSnapshot().candidates).toEqual(['新一轮的建议'])
  })

  it('user Alt+Enter sends highlighted candidate once while plain Enter and repeat Alt+Enter never double-send', async () => {
    // Given: three visible candidates and active index switched to 1 via Alt+ArrowDown
    const h = makeHarness()
    const fake = makeFakeActions()
    await showLatest(h, fake, 1, 10)
    const down = keyEvent('ArrowDown', { altKey: true })
    h.controller.handleKey(down.event)
    const plainEnter = keyEvent('Enter')
    // When: user presses plain Enter first, then Alt+Enter twice
    const plainHandled = h.controller.handleKey(plainEnter.event)
    const altEnter = keyEvent('Enter', { altKey: true })
    const secondAltEnter = keyEvent('Enter', { altKey: true })
    const handled = h.controller.handleKey(altEnter.event)
    const secondHandled = h.controller.handleKey(secondAltEnter.event)
    // Then: plain Enter passed through; Alt+Enter sent candidate 1 once, consumed the event, collapsed, and ignored repeat
    expect(plainHandled).toBe(false)
    expect(plainEnter.record).toEqual({ prevented: 0, stopped: 0 })
    expect(handled).toBe(true)
    expect(altEnter.record).toEqual({ prevented: 1, stopped: 1 })
    expect(secondHandled).toBe(false)
    expect(secondAltEnter.record).toEqual({ prevented: 0, stopped: 0 })
    expect(fake.insertCalls.map(call => call.text)).toEqual(['运行测试验证'])
    expect(fake.submitCalls).toEqual(['运行测试验证'])
    expect(fake.setDraftCalls).toEqual([])
    expect(h.controller.getSnapshot().visible).toBe(false)
  })

  it('user collapses on Escape and switches with Alt+Up and Alt+Down without swallowing plain Enter', async () => {
    // Given: three visible candidates at index 0
    const h = makeHarness()
    const fake = makeFakeActions()
    await showLatest(h, fake, 1, 10)
    const down1 = keyEvent('ArrowDown', { altKey: true })
    const down2 = keyEvent('ArrowDown', { altKey: true })
    const down3 = keyEvent('ArrowDown', { altKey: true })
    const up1 = keyEvent('ArrowUp', { altKey: true })
    const enter = keyEvent('Enter')
    const esc = keyEvent('Escape')
    const secondEsc = keyEvent('Escape')
    // When: Alt+Down cycles forward and wraps, Alt+Up wraps backward, plain Enter passes, Esc collapses once
    const r1 = h.controller.handleKey(down1.event)
    const r2 = h.controller.handleKey(down2.event)
    const r3 = h.controller.handleKey(down3.event)
    const indexAfterWrap = h.controller.getSnapshot().activeIndex
    const r4 = h.controller.handleKey(up1.event)
    const indexAfterUp = h.controller.getSnapshot().activeIndex
    const plainEnter = h.controller.handleKey(enter.event)
    const escHandled = h.controller.handleKey(esc.event)
    const secondEscHandled = h.controller.handleKey(secondEsc.event)
    // Then: indices moved 0->1->2->0->2, plain Enter was not consumed, Esc consumed once and second Esc passes through without send
    expect([r1, r2, r3, indexAfterWrap, r4, indexAfterUp]).toEqual([true, true, true, 0, true, 2])
    expect(down1.record).toEqual({ prevented: 1, stopped: 1 })
    expect(plainEnter).toBe(false)
    expect(enter.record).toEqual({ prevented: 0, stopped: 0 })
    expect(escHandled).toBe(true)
    expect(esc.record).toEqual({ prevented: 1, stopped: 1 })
    expect(secondEscHandled).toBe(false)
    expect(secondEsc.record).toEqual({ prevented: 0, stopped: 0 })
    expect(h.controller.getSnapshot().visible).toBe(false)
    expect(fake.submitCalls).toEqual([])
    h.controller.observe(facts({ turn: 1, seq: 10 }), fake.actions, 'obs-s1-1')
    await flushMicrotasks()
    expect(h.fetchCalls).toHaveLength(1)
  })

  it('user yields keyboard priority to IME composition, open slash or mention menus and modals', async () => {
    // Given: visible predictions
    const h = makeHarness()
    const fake = makeFakeActions()
    await showLatest(h, fake, 1, 10)
    const imeEsc = keyEvent('Escape', { isComposing: true })
    const ime229 = keyEvent('Escape', { keyCode: 229 })
    const menuEsc = keyEvent('Escape')
    const menuAltEnter = keyEvent('Enter', { altKey: true })
    const modalEsc = keyEvent('Escape')
    // When: IME composition or open menu/modal guards are active
    const results = [
      h.controller.handleKey(imeEsc.event, {}),
      h.controller.handleKey(ime229.event, {}),
      h.controller.handleKey(menuEsc.event, { menuOpen: true }),
      h.controller.handleKey(menuAltEnter.event, { menuOpen: true }),
      h.controller.handleKey(modalEsc.event, { modalOpen: true }),
    ]
    // Then: every key passes through untouched, predictions stay open, and nothing was sent
    expect(results).toEqual([false, false, false, false, false])
    for (const rec of [imeEsc, ime229, menuEsc, menuAltEnter, modalEsc]) {
      expect(rec.record).toEqual({ prevented: 0, stopped: 0 })
    }
    expect(h.controller.getSnapshot().visible).toBe(true)
    expect(h.controller.getSnapshot().activeIndex).toBe(0)
    expect(fake.submitCalls).toEqual([])
  })

  it('user bounded failures retry once per turn then offer retry and recover on a later turn', async () => {
    // Given: six failing responses followed by a normal response across four distinct completed turns under fake timers
    vi.useFakeTimers()
    const h = makeHarness()
    try {
      const modes: ('http500' | 'badOk' | 'throw')[] = ['http500', 'badOk', 'throw', 'http500', 'badOk', 'throw']
      h.respond(() => {
        const mode = modes[h.fetchCalls.length - 1]
        if (mode === 'http500') return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) } as unknown as Response)
        if (mode === 'badOk') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: false, error: 'internal_error' }) } as unknown as Response)
        return Promise.reject(new TypeError('network offline'))
      })
      const fake = makeFakeActions()
      // When: three turns each fail their initial and single auto-retried call, then a fourth turn succeeds
      for (let turn = 1; turn <= 3; turn += 1) {
        await showLatest(h, fake, turn, turn * 10)
        await vi.advanceTimersByTimeAsync(PREDICTION_RETRY_DELAY_MS)
        await flushMicrotasks()
      }
      const afterFailures = { ...h.controller.getSnapshot() }
      const callsAfterFailures = h.fetchCalls.length
      h.respond(() => Promise.resolve(okResponse(['恢复后的下一步指令'])))
      await showLatest(h, fake, 4, 40)
      // Then: each turn made at most two attempts without infinite loops and the fourth turn recovers cleanly
      expect(afterFailures.visible).toBe(false)
      expect(afterFailures.retry).toBe(true)
      expect(afterFailures.turn).toBe(3)
      expect(callsAfterFailures).toBe(6)
      expect(h.fetchCalls).toHaveLength(7)
      expect(h.controller.getSnapshot().candidates).toEqual(['恢复后的下一步指令'])
      expect(h.controller.getSnapshot().visible).toBe(true)
      expect(h.controller.getSnapshot().turn).toBe(4)
      expect(h.controller.getSnapshot().retry).toBeUndefined()
    } finally {
      h.controller.dispose()
      vi.useRealTimers()
    }
  })

  it('user times out a hung client fetch and aborts its signal deterministically', async () => {
    // Given: fake timers and a fetch that only settles by rejecting when its signal aborts
    vi.useFakeTimers()
    try {
      const h = makeHarness({ extraOptions: { timeoutMs: 1_000 } })
      h.respond(record => new Promise<Response>((_resolve, reject) => {
        record.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      }))
      const fake = makeFakeActions()
      h.controller.observe(facts({ turn: 1, seq: 10 }), fake.actions, 'obs-timeout')
      // When: the timeout deadline elapses without a response
      await vi.advanceTimersByTimeAsync(1_000)
      await flushMicrotasks()
      // Then: the request signal aborted and no candidates became visible or sent
      expect(h.fetchCalls[0]?.signal?.aborted).toBe(true)
      expect(h.controller.getSnapshot().visible).toBe(false)
      expect(fake.submitCalls).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('operator installs prediction on conversation.chat.turnTail only and cleans up listeners and inflight work on dispose', async () => {
    // Given: a minimal client context with fake slots and key listener registration
    const registered: { options: Record<string, unknown>; component: unknown }[] = []
    const injectKeys: string[] = []
    let unregisterCalls = 0
    let slotWaitDisposers = 0
    let removedKeyListeners = 0
    let capturedKeyListener: ((event: KeyboardEvent) => void) | undefined
    const teardowns: (() => void)[] = []
    const slots = {
      inject(key: string, callback: () => () => void) {
        injectKeys.push(key)
        const inner = callback()
        return () => { slotWaitDisposers += 1; inner() }
      },
      register(options: Record<string, unknown>, component: unknown) {
        registered.push({ options, component })
        return () => { unregisterCalls += 1 }
      },
    }
    const ctx = {
      get(name: string) { return name === 'slots' ? slots : undefined },
      effect(fn: () => () => void) { teardowns.push(fn()); return () => {} },
    } as unknown as Context
    const controller = installPredictionClient(ctx, () => ({ promptPrediction: true, predictionCandidates: 3 }), {
      fetchImpl: (() => Promise.resolve(okResponse(['安装后的候选一', '安装后的候选二']))) as unknown as typeof fetch,
      addKeyListener(listener: (event: KeyboardEvent) => void) {
        capturedKeyListener = listener
        return () => { removedKeyListeners += 1 }
      },
      isLiangShenSession: () => true,
    })
    const fake = makeFakeActions()
    controller.observe(facts({ turn: 1, seq: 10 }), fake.actions, 'obs-install')
    await flushMicrotasks()
    // When: the component registration face is inspected and plugin teardown runs
    const injectFn = registered[0]?.options.inject as (() => { prediction: { getSnapshot(): { visible: boolean } } }) | undefined
    const faceSnapshot = injectFn?.().prediction.getSnapshot()
    for (const teardown of teardowns) teardown()
    // Then: slot id and scope key match official turnTail (never composer input dock) and teardown removes every resource
    expect(injectKeys).toEqual(['conversation.chat.turnTail'])
    expect(registered).toHaveLength(1)
    expect(registered[0]?.options.name).toBe('conversation.chat.turnTail')
    expect(registered[0]?.options.id).toBe(PREDICTION_SLOT_ID)
    expect(faceSnapshot?.visible).toBe(true)
    expect(capturedKeyListener).toBeInstanceOf(Function)
    expect(removedKeyListeners).toBe(1)
    expect(unregisterCalls).toBe(1)
    expect(slotWaitDisposers).toBe(1)
    expect(controller.getSnapshot().visible).toBe(false)
    expect(controller.getSnapshot().candidates).toEqual([])
  })

  it('user refreshes live candidates on signature change and cancels work immediately when config subscription fires', async () => {
    // Given: installed client with three visible candidates and a subscribeConfig hook
    let config = { promptPrediction: true, predictionCandidates: 3 }
    let configListener: (() => void) | undefined
    let unsubscribed = 0
    const limits: number[] = []
    const teardowns: (() => void)[] = []
    const ctx = {
      get() { return undefined },
      effect(fn: () => () => void) { teardowns.push(fn()); return () => {} },
    } as unknown as Context
    const controller = installPredictionClient(ctx, () => config, {
      fetchImpl: ((_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { limit?: number }
        limits.push(parsed.limit ?? -1)
        return Promise.resolve(okResponse(['候选一指令', '候选二指令', '候选三指令']))
      }) as unknown as typeof fetch,
      addKeyListener: () => () => {},
      isLiangShenSession: () => true,
      subscribeConfig(listener: () => void) {
        configListener = listener
        return () => { unsubscribed += 1 }
      },
    })
    const fake = makeFakeActions()
    controller.observe(facts({ turn: 1, seq: 10 }), fake.actions, 'obs-cfg')
    await flushMicrotasks()
    // When: user lowers predictionCandidates to 1 and then disables promptPrediction
    config = { promptPrediction: true, predictionCandidates: 1 }
    configListener?.()
    const hiddenDuringRefetch = controller.getSnapshot().visible
    await flushMicrotasks()
    const afterShrink = controller.getSnapshot().candidates
    config = { promptPrediction: false, predictionCandidates: 1 }
    configListener?.()
    for (const teardown of teardowns) teardown()
    // Then: candidate count change hid old list and refetched once with limit 1; disable hid and teardown released subscription
    expect(limits).toEqual([3, 1])
    expect(hiddenDuringRefetch).toBe(false)
    expect(afterShrink).toEqual(['候选一指令'])
    expect(unsubscribed).toBe(1)
    expect(controller.getSnapshot().visible).toBe(false)
  })
  it('user model catalog store loads safe deduplicated options and coalesces concurrent loads', async () => {
    // Given: a deferred fetch response carrying duplicate models and credential-like extra fields
    const deferred = Promise.withResolvers<Response>()
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchImpl = ((url: string, init: RequestInit = {}) => {
      calls.push({ url, init })
      return deferred.promise
    }) as unknown as typeof fetch
    const store = new PredictionModelCatalogStore({ fetchImpl })
    try {
      // When: two loads start while the first request is still in flight and then resolve
      const first = store.load()
      const second = store.load()
      const loadingSnapshot = store.getSnapshot()
      deferred.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          ok: true,
          models: [
            { provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek Chat', apiKey: 'sk-browser-secret' },
            { provider: 'deepseek', model: 'deepseek-chat', label: 'Duplicate' },
            { provider: 'openrouter', model: 'anthropic/claude-3.5', label: '' },
          ],
        }),
      } as unknown as Response)
      await Promise.all([first, second])
      // Then: one GET request ran with same-origin credentials, state is ready, and only safe unique triples remain
      expect(first === second).toBe(true)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.url).toBe(PREDICTION_MODEL_CLIENT_ROUTE)
      expect(calls[0]?.init.method).toBe('GET')
      expect(calls[0]?.init.credentials).toBe('same-origin')
      expect(loadingSnapshot.status).toBe('loading')
      expect(store.getSnapshot()).toEqual({
        status: 'ready',
        partial: false,
        models: [
          { provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek Chat' },
          { provider: 'openrouter', model: 'anthropic/claude-3.5', label: 'anthropic/claude-3.5' },
        ],
      })
      expect(JSON.stringify(store.getSnapshot()).includes('sk-browser-secret')).toBe(false)
    } finally {
      store.dispose()
    }
  })

  it('user model catalog store distinguishes empty and partial catalogs from failures and recovers on retry', async () => {
    // Given: scripted fetch outcomes covering empty, partial, HTTP failure, invalid payload, network throw, and recovery
    const steps: Array<() => Promise<Response>> = [
      () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, models: [] }) } as unknown as Response),
      () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, partial: true, models: [{ provider: 'p', model: 'm', label: 'M' }] }) } as unknown as Response),
      () => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ ok: false, error: 'internal_error' }) } as unknown as Response),
      () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: false, error: 'internal_error' }) } as unknown as Response),
      () => Promise.reject(new Error('network offline')),
      () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, models: [{ provider: 'p', model: 'm2', label: 'M2' }] }) } as unknown as Response),
    ]
    let index = 0
    const fetchImpl = (() => {
      const step = steps[index]
      index += 1
      return step ? step() : Promise.reject(new Error('unexpected fetch'))
    }) as unknown as typeof fetch
    const store = new PredictionModelCatalogStore({ fetchImpl })
    try {
      // When: load runs once per scripted step
      await store.load()
      const emptySnap = store.getSnapshot()
      await store.load()
      const partialSnap = store.getSnapshot()
      await store.load()
      const httpErrorSnap = store.getSnapshot()
      await store.load()
      const payloadErrorSnap = store.getSnapshot()
      await store.load()
      const networkErrorSnap = store.getSnapshot()
      await store.load()
      const recoveredSnap = store.getSnapshot()
      // Then: empty and partial are ready states, failures retain last ready models without marking them invalid, and retry recovers
      expect(emptySnap).toEqual({ status: 'ready', models: [], partial: false })
      expect(partialSnap.status).toBe('ready')
      expect(partialSnap.partial).toBe(true)
      expect(partialSnap.models).toEqual([{ provider: 'p', model: 'm', label: 'M' }])
      for (const failed of [httpErrorSnap, payloadErrorSnap, networkErrorSnap]) {
        expect(failed.status).toBe('error')
        expect(failed.models).toEqual([{ provider: 'p', model: 'm', label: 'M' }])
        expect(failed.partial).toBe(true)
      }
      expect(recoveredSnap).toEqual({ status: 'ready', partial: false, models: [{ provider: 'p', model: 'm2', label: 'M2' }] })
    } finally {
      store.dispose()
    }
  })

  it('user model catalog store aborts in-flight work on dispose and ignores late results', async () => {
    // Given: an unresolved fetch and a store that is disposed mid-load
    const deferred = Promise.withResolvers<Response>()
    let requestSignal: AbortSignal | null | undefined
    let callCount = 0
    const fetchImpl = ((_url: string, init: RequestInit = {}) => {
      callCount += 1
      requestSignal = init.signal
      return deferred.promise
    }) as unknown as typeof fetch
    const store = new PredictionModelCatalogStore({ fetchImpl })
    const pending = store.load()
    // When: dispose aborts the request and the network later answers successfully
    store.dispose()
    deferred.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ ok: true, models: [{ provider: 'p', model: 'late', label: 'Late' }] }),
    } as unknown as Response)
    await pending
    await store.load()
    // Then: abort reached fetch, no late catalog is published, and disposed store issues no further requests
    expect(requestSignal?.aborted).toBe(true)
    expect(store.getSnapshot().status).toBe('loading')
    expect(store.getSnapshot().models).toEqual([])
    expect(callCount).toBe(1)
  })

  it('user non-completed end reasons and closing-less turns neither request nor displace previous real reply candidates', async () => {
    // Given: valid candidates already visible on latest completed turn 1
    const h = makeHarness()
    const fake = makeFakeActions()
    await showLatest(h, fake, 1, 10)
    const initialVisible = h.controller.getSnapshot().visible
    const badVariants: Partial<PredictionInputFacts>[] = [
      { turnEndReason: 'aborted' },
      { turnEndReason: 'error' },
      { turnEndReason: 'blocked' },
      { turnEndReason: 'interrupted' },
      { turnEndReason: 'max-tokens' },
      { turnEndReason: undefined },
      { closingTextPresent: false },
      { turnClosed: false },
    ]
    const displacementFlags: boolean[] = []
    const freshCounts: number[] = []
    // When: turn 2 tails with each non-qualifying shape observe after turn 1, then each is tested on a fresh controller alone
    for (const variant of badVariants) {
      h.controller.observe(facts({ turn: 2, seq: 20, ...variant }), fake.actions, 'bad-turn-2')
      displacementFlags.push(h.controller.getSnapshot().visible && h.controller.getSnapshot().turn === 1)
      const fresh = makeHarness()
      fresh.controller.observe(facts({ turn: 2, seq: 20, ...variant }), fake.actions, 'fresh-bad')
      await flushMicrotasks()
      freshCounts.push(fresh.fetchCalls.length)
      fresh.controller.dispose()
    }
    await flushMicrotasks()
    // Then: turn 1 candidates stay untouched and no bad variant triggers any request on its own or alongside turn 1
    expect(initialVisible).toBe(true)
    expect(displacementFlags).toEqual(badVariants.map(() => true))
    expect(freshCounts).toEqual(badVariants.map(() => 0))
    expect(h.fetchCalls).toHaveLength(1)
    expect(h.controller.getSnapshot().turn).toBe(1)
  })

  it('user follow-mode session model switch cancels in-flight and collapses visible candidates then regenerates on current turn', async () => {
    // Given: follow-mode controller with session model A whose first request hangs
    const h = makeHarness()
    const slow = Promise.withResolvers<Response>()
    const responses = [
      slow.promise,
      Promise.resolve(okResponse(['模型 B 的建议'])),
      Promise.resolve(okResponse(['模型 C 的建议'])),
    ]
    let callIndex = 0
    h.respond(() => responses[callIndex++] ?? Promise.resolve(okResponse([])))
    const fake = makeFakeActions()
    h.controller.observe(facts({ turn: 1, seq: 10, sessionModel: 'p/model-a' }), fake.actions, 'obs-1')
    // When: model/selection switches session model to B while A request is in flight
    h.controller.observe(facts({ turn: 1, seq: 10, sessionModel: 'p/model-b' }), fake.actions, 'obs-1')
    const oldAbortedOnSwitch = h.fetchCalls[0]?.signal?.aborted
    await flushMicrotasks()
    const visibleAfterB = h.controller.getSnapshot()
    // And: once B suggestions are visible another switch to C hides them synchronously and refetches)
    h.controller.observe(facts({ turn: 1, seq: 10, sessionModel: 'p/model-c' }), fake.actions, 'obs-1')
    const visibleImmediatelyAfterC = h.controller.getSnapshot().visible
    await flushMicrotasks()
    // Then: switch A->B aborted A, B rendered; switch B->C collapsed B immediately and rendered C for same turn
    expect(oldAbortedOnSwitch).toBe(true)
    expect(visibleAfterB.visible).toBe(true)
    expect(visibleAfterB.candidates).toEqual(['模型 B 的建议'])
    expect(visibleAfterB.signature).toContain('p/model-b')
    expect(visibleImmediatelyAfterC).toBe(false)
    expect(h.fetchCalls).toHaveLength(3)
    expect(h.controller.getSnapshot().candidates).toEqual(['模型 C 的建议'])
    expect(h.controller.getSnapshot().signature).toContain('p/model-c')
    expect(h.controller.getSnapshot().turn).toBe(1)
  })

  it('user request signature matrix refetches on model candidate and toggle changes but never loops on failure or empty', async () => {
    // Given: mutable config and programmable response payloads
    vi.useFakeTimers()
    let cfg: HarnessConfig = { promptPrediction: true, predictionCandidates: 3, predictionModel: '' }
    const requests: Array<{ limit?: number }> = []
    let replyMode: 'ok' | 'empty' | 'http500' = 'ok'
    const fetchImpl = ((_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { limit?: number }
      requests.push(body)
      if (replyMode === 'http500') return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) } as unknown as Response)
      if (replyMode === 'empty') return Promise.resolve(okResponse([]))
      return Promise.resolve(okResponse(['甲指令', '乙指令', '丙指令']))
    }) as unknown as typeof fetch
    const live = new PredictionClientController(
      { locale: { getLocale: () => ({ active: 'zh' }) } } as unknown as Context,
      () => cfg,
      { fetchImpl, isLiangShenSession: () => true, addKeyListener: () => () => {} },
    )
    const fake = makeFakeActions()
    const step = async (next: HarnessConfig, sessionModel = 'sess/m1'): Promise<void> => {
      cfg = next
      live.observe(facts({ turn: 1, seq: 10, sessionModel }), fake.actions, 'matrix')
      live.refreshConfig()
      await flushMicrotasks()
    }
    try {
      // When: positive changes and negative same-signature repeats run in sequence
      await step({ promptPrediction: true, predictionCandidates: 3, predictionModel: '' }, 'sess/m1')
      const afterBase = { calls: requests.length, visible: live.getSnapshot().visible }
      await step({ promptPrediction: true, predictionCandidates: 3, predictionModel: '' }, 'sess/m1')
      const afterSameRepeat = requests.length

      await step({ promptPrediction: true, predictionCandidates: 1, predictionModel: '' }, 'sess/m1')
      const afterCandidates1 = { calls: requests.length, limit: requests.at(-1)?.limit, count: live.getSnapshot().candidates.length }
      await step({ promptPrediction: true, predictionCandidates: 3, predictionModel: '' }, 'sess/m1')
      const afterCandidates3 = { calls: requests.length, limit: requests.at(-1)?.limit, count: live.getSnapshot().candidates.length }

      await step({ promptPrediction: true, predictionCandidates: 3, predictionModel: 'ov/model-a' }, 'sess/m1')
      const afterOverrideA = requests.length
      await step({ promptPrediction: true, predictionCandidates: 3, predictionModel: 'ov/model-a' }, 'sess/other-ignored')
      const afterSessionSwitchUnderOverride = requests.length
      await step({ promptPrediction: true, predictionCandidates: 3, predictionModel: 'ov/model-b' }, 'sess/other-ignored')
      const afterOverrideB = requests.length

      await step({ promptPrediction: false, predictionCandidates: 3, predictionModel: 'ov/model-b' }, 'sess/m1')
      const visibleWhenOff = live.getSnapshot().visible
      await step({ promptPrediction: true, predictionCandidates: 3, predictionModel: 'ov/model-b' }, 'sess/m1')
      const afterToggleBackOn = { calls: requests.length, visible: live.getSnapshot().visible }

      await step({ promptPrediction: true, predictionCandidates: 3, predictionModel: '' }, 'sess/m2')
      const afterFollowSessionModelChange = { calls: requests.length, visible: live.getSnapshot().visible }

      replyMode = 'empty'
      await step({ promptPrediction: true, predictionCandidates: 2, predictionModel: '' }, 'sess/m2')
      const afterEmpty = requests.length
      await step({ promptPrediction: true, predictionCandidates: 2, predictionModel: '' }, 'sess/m2')
      await step({ promptPrediction: true, predictionCandidates: 2, predictionModel: '' }, 'sess/m2')
      const afterEmptyRepeats = requests.length
      replyMode = 'ok'
      await step({ promptPrediction: true, predictionCandidates: 2, predictionModel: 'ov/retry' }, 'sess/m2')
      const afterRetryAfterEmpty = { calls: requests.length, visible: live.getSnapshot().visible }

      replyMode = 'http500'
      await step({ promptPrediction: true, predictionCandidates: 2, predictionModel: 'ov/http-fail' }, 'sess/m2')
      const afterHttpFail = requests.length
      await step({ promptPrediction: true, predictionCandidates: 2, predictionModel: 'ov/http-fail' }, 'sess/m2')
      const afterHttpFailRepeat = requests.length
      replyMode = 'ok'
      await step({ promptPrediction: true, predictionCandidates: 1, predictionModel: 'ov/http-fail' }, 'sess/m2')
      const afterRetryAfterHttpFail = { calls: requests.length, visible: live.getSnapshot().visible, count: live.getSnapshot().candidates.length }

      // Then: every positive signature change fetched exactly once; same-signature repeats and failures never looped; retries succeeded
      expect(afterBase).toEqual({ calls: 1, visible: true })
      expect(afterSameRepeat).toBe(1)
      expect(afterCandidates1).toEqual({ calls: 2, limit: 1, count: 1 })
      expect(afterCandidates3).toEqual({ calls: 3, limit: 3, count: 3 })
      expect(afterOverrideA).toBe(4)
      expect(afterSessionSwitchUnderOverride).toBe(4)
      expect(afterOverrideB).toBe(5)
      expect(visibleWhenOff).toBe(false)
      expect(afterToggleBackOn).toEqual({ calls: 6, visible: true })
      expect(afterFollowSessionModelChange).toEqual({ calls: 7, visible: true })
      expect(afterEmpty).toBe(8)
      expect(afterEmptyRepeats).toBe(8)
      expect(afterRetryAfterEmpty).toEqual({ calls: 9, visible: true })
      expect(afterHttpFail).toBe(10)
      expect(afterHttpFailRepeat).toBe(10)
      expect(afterRetryAfterHttpFail).toEqual({ calls: 11, visible: true, count: 1 })
    } finally {
      live.dispose()
      vi.useRealTimers()
    }
  })

  it('user model catalog GET timeout bounds a fetch that ignores abort, keeps prior options and clears timers on retry and dispose', async () => {
    // Given: fake timers, first load ready with model A, second load a hanging promise that never rejects on abort
    vi.useFakeTimers()
    try {
      let call = 0
      let hungSignal: AbortSignal | undefined
      const fetchImpl = ((_url: string, init: RequestInit = {}) => {
        call += 1
        if (call === 1) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, models: [{ provider: 'p', model: 'm1', label: 'M1' }] }) } as unknown as Response)
        if (call === 2 || call === 4) {
          if (call === 2) hungSignal = init.signal ?? undefined
          return new Promise<Response>(() => {})
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, models: [{ provider: 'p', model: 'm2', label: 'M2' }] }) } as unknown as Response)
      }) as unknown as typeof fetch
      const store = new PredictionModelCatalogStore({ fetchImpl, timeoutMs: 1_000 })
      await store.load()
      // When: second GET hangs past its timeout, third retry succeeds, fourth hanging GET is disposed
      const hangingLoad = store.load()
      const loadingSnap = store.getSnapshot()
      await vi.advanceTimersByTimeAsync(1_000)
      await hangingLoad
      const errorSnap = store.getSnapshot()
      const timersAfterTimeout = vi.getTimerCount()
      await store.load()
      const recoveredSnap = store.getSnapshot()
      const pendingBeforeDispose = store.load()
      const timersBeforeDispose = vi.getTimerCount()
      store.dispose()
      await pendingBeforeDispose
      // Then: loading retained prior options, timeout aborted and set error while keeping prior options, retry recovered, dispose cleared timer immediately
      expect(loadingSnap.status).toBe('loading')
      expect(loadingSnap.models).toHaveLength(1)
      expect(hungSignal?.aborted).toBe(true)
      expect(errorSnap.status).toBe('error')
      expect(errorSnap.models).toEqual([{ provider: 'p', model: 'm1', label: 'M1' }])
      expect(timersAfterTimeout).toBe(0)
      expect(recoveredSnap).toEqual({ status: 'ready', partial: false, models: [{ provider: 'p', model: 'm2', label: 'M2' }] })
      expect(timersBeforeDispose).toBe(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('user default client timeout is pinned at 66s above host 60s and aborts once without auto-retry', async () => {
    // Given: fake timers and controller with no custom timeoutMs so PREDICTION_CLIENT_TIMEOUT_MS applies
    vi.useFakeTimers()
    try {
      const h = makeHarness()
      h.respond(record => new Promise<Response>((_resolve, reject) => {
        record.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      }))
      const fake = makeFakeActions()
      // When: request stays pending past 65s and then reaches 66s, followed by same-signature refresh
      h.controller.observe(facts({ turn: 1, seq: 10 }), fake.actions, 'obs-66s')
      await vi.advanceTimersByTimeAsync(65_000)
      const aliveAt65s = h.fetchCalls[0]?.signal?.aborted === false
      await vi.advanceTimersByTimeAsync(1_000)
      await flushMicrotasks()
      const abortedAt66s = h.fetchCalls[0]?.signal?.aborted === true
      h.controller.refreshConfig()
      h.controller.observe(facts({ turn: 1, seq: 10 }), fake.actions, 'obs-66s')
      // Then: 66s client budget sits above 60s host budget, aborts exactly once, and never auto-retries same signature
      expect(PREDICTION_CLIENT_TIMEOUT_MS).toBe(66_000)
      expect(PREDICTION_TIMEOUT_MS).toBe(60_000)
      expect(PREDICTION_CLIENT_TIMEOUT_MS).toBeGreaterThan(PREDICTION_TIMEOUT_MS)
      expect(aliveAt65s).toBe(true)
      expect(abortedAt66s).toBe(true)
      expect(h.fetchCalls).toHaveLength(1)
      expect(h.controller.getSnapshot().visible).toBe(false)
      expect(fake.submitCalls).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('user controller rebuild with same storage and unchanged config restores exact candidates with zero POST and live draftRev', async () => {
    // Given: first controller generated and persisted candidates for turn 2 seq 20 at draftRev 7
    const backing = makeMemoryStorage()
    const original = ['补充单元测试', '运行测试验证', '总结本次改动']
    const h1 = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake1 = makeFakeActions({ draftRev: 7 })
    await observePersisted(h1, fake1, { turn: 2, seq: 20 })
    const storedVisible = diskRecordOf(backing, 's1')
    h1.controller.dispose()
    // When: a brand-new controller over the same storage receives current empty draft at a newer live draftRev 19
    const h2 = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake2 = makeFakeActions({ draftRev: 19 })
    await observePersisted(h2, fake2, { turn: 2, seq: 20 })
    // Then: exact original candidates restored, snapshot uses draftRev 19 (not 7), and zero POST requests were sent
    expect(storedVisible?.visible).toBe(true)
    expect(storedVisible?.candidates).toEqual(original)
    expect(h2.fetchCalls).toHaveLength(0)
    expect(h2.controller.getSnapshot().visible).toBe(true)
    expect(h2.controller.getSnapshot().candidates).toEqual(original)
    expect(h2.controller.getSnapshot().draftRev).toBe(19)
    expect(h2.controller.getSnapshot().turn).toBe(2)
    expect(h2.controller.getSnapshot().seq).toBe(20)
    h2.controller.dispose()
  })

  it('user dismiss tombstone persists across controller rebuild without resurrection or POST on the same signature', async () => {
    // Given: visible candidates persisted and then dismissed
    const backing = makeMemoryStorage()
    const h1 = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake1 = makeFakeActions()
    await observePersisted(h1, fake1, { turn: 1, seq: 10 })
    const dismissedOk = h1.controller.dismiss()
    h1.controller.dispose()
    const tombstone = diskRecordOf(backing, 's1')
    // When: a rebuilt controller over the same storage observes the same turn and config
    const h2 = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake2 = makeFakeActions()
    await observePersisted(h2, fake2, { turn: 1, seq: 10 })
    h2.controller.refreshConfig()
    await flushMicrotasks()
    const adoptAfterDismiss = h2.controller.adopt(0)
    // Then: tombstone stays dismissed with no visible candidates, zero POST, and no send
    expect(dismissedOk).toBe(true)
    expect(tombstone).toMatchObject({ visible: false, dismissed: true, consumed: false })
    expect(h2.fetchCalls).toHaveLength(0)
    expect(h2.controller.getSnapshot().visible).toBe(false)
    expect(adoptAfterDismiss).toBe(false)
    expect(fake2.submitCalls).toEqual([])
    h2.controller.dispose()
  })

  it('user consumed tombstone after adopt blocks reload resurrection while failed insertText never writes consumed', async () => {
    // Given: one controller that adopts and one whose insertText refuses
    const goodStore = makeMemoryStorage()
    const hGood = makeHarness({ extraOptions: { storage: goodStore.storage } })
    const fakeGood = makeFakeActions()
    await observePersisted(hGood, fakeGood, { turn: 1, seq: 10 })
    const adoptOk = hGood.controller.adopt(1, { turn: 1, seq: 10 })
    const consumedDisk = diskRecordOf(goodStore, 's1')
    hGood.controller.dispose()

    const hReload = makeHarness({ extraOptions: { storage: goodStore.storage } })
    const fakeReload = makeFakeActions()
    await observePersisted(hReload, fakeReload, { turn: 1, seq: 10 })

    const failStore = makeMemoryStorage()
    const hFail = makeHarness({ extraOptions: { storage: failStore.storage } })
    const fakeFail = makeFakeActions({ insertForceFalse: true })
    await observePersisted(hFail, fakeFail, { turn: 1, seq: 10 })
    const failedAdopt = hFail.controller.adopt(0, { turn: 1, seq: 10 })
    const afterFailDisk = diskRecordOf(failStore, 's1')
    hFail.controller.dispose()
    // When: reload after failed insert observes again
    const hFailReload = makeHarness({ extraOptions: { storage: failStore.storage } })
    const fakeFailReload = makeFakeActions()
    await observePersisted(hFailReload, fakeFailReload, { turn: 1, seq: 10 })
    // Then: successful adopt wrote consumed tombstone blocking reload, while failed insert kept visible record and reload restores it without POST
    expect(adoptOk).toBe(true)
    expect(consumedDisk).toMatchObject({ visible: false, dismissed: false, consumed: true })
    expect(hReload.fetchCalls).toHaveLength(0)
    expect(hReload.controller.getSnapshot().visible).toBe(false)
    expect(fakeReload.submitCalls).toEqual([])
    expect(fakeReload.insertCalls).toEqual([])
    expect(failedAdopt).toBe(false)
    expect(afterFailDisk).toMatchObject({ visible: true, dismissed: false, consumed: false })
    expect(hFailReload.fetchCalls).toHaveLength(0)
    expect(hFailReload.controller.getSnapshot().visible).toBe(true)
    hReload.controller.dispose()
    hFailReload.controller.dispose()
  })

  it('user non-empty draft after reload keeps stored record hidden and restores after draft clears with new draftRev and no POST', async () => {
    // Given: stored visible candidates from a prior controller
    const backing = makeMemoryStorage()
    const h1 = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake1 = makeFakeActions({ draftRev: 5 })
    await observePersisted(h1, fake1, { turn: 1, seq: 10 })
    h1.controller.dispose()
    // When: rebuilt controller first sees a non-empty draft then draft cleared at draftRev 41
    const h2 = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake2 = makeFakeActions({ draft: '临时输入', draftRev: 40 })
    await observePersisted(h2, fake2, { turn: 1, seq: 10, draft: '临时输入', draftRev: 40 })
    h2.controller.observe(facts({ turn: 1, seq: 10, draft: '临时输入', draftRev: 40 }), fake2.actions, 'obs-s1-1')
    const hiddenWithDraft = h2.controller.getSnapshot().visible
    const keptOnDisk = diskRecordOf(backing, 's1')
    fake2.state.draft = ''
    fake2.state.draftRev = 41
    h2.controller.observe(facts({ turn: 1, seq: 10, draft: '', draftRev: 41 }), fake2.actions, 'obs-s1-1')
    await flushMicrotasks()
    // Then: hidden while non-empty, kept on disk, restored with draftRev 41 and zero POST after clearing
    expect(hiddenWithDraft).toBe(false)
    expect(keptOnDisk?.visible).toBe(true)
    expect(h2.controller.getSnapshot().visible).toBe(true)
    expect(h2.controller.getSnapshot().draftRev).toBe(41)
    expect(h2.controller.getSnapshot().candidates).toEqual(['补充单元测试', '运行测试验证', '总结本次改动'])
    expect(h2.fetchCalls).toHaveLength(0)
    h2.controller.dispose()
  })

  it('user initial config refresh does not clear storage while real candidate count model and toggle changes refetch', async () => {
    // Given: a stored record produced with predictionCandidates 3 and follow model sess/m1
    const backing = makeMemoryStorage()
    const h1 = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake1 = makeFakeActions()
    h1.controller.observe(facts({ turn: 1, seq: 10, sessionModel: 'sess/m1' }), fake1.actions, 'obs-init')
    await flushMicrotasks()
    h1.controller.dispose()
    // When: fresh controller calls refreshConfig before observe with unchanged config, then observes
    const hSame = makeHarness({ extraOptions: { storage: backing.storage } })
    hSame.controller.refreshConfig()
    const hSameFake = makeFakeActions()
    hSame.controller.observe(facts({ turn: 1, seq: 10, sessionModel: 'sess/m1' }), hSameFake.actions, 'obs-same')
    await flushMicrotasks()

    // Given/When: another fresh controller where candidate count differs before reload
    const hCount = makeHarness({ config: { promptPrediction: true, predictionCandidates: 1 }, extraOptions: { storage: backing.storage } })
    const hCountFake = makeFakeActions()
    await observePersisted(hCount, hCountFake, { turn: 1, seq: 10, sessionModel: 'sess/m1' })
    await flushMicrotasks()
    hSame.controller.dispose()
    hCount.controller.dispose()

    // When: a fresh controller starts enabled then user toggles promptPrediction off then on in-session
    const toggleStore = makeMemoryStorage()
    let cfg: HarnessConfig = { promptPrediction: true, predictionCandidates: 3 }
    let postCount = 0
    const tController = new PredictionClientController(
      { locale: { getLocale: () => ({ active: 'zh' }) } } as unknown as Context,
      () => cfg,
      {
        storage: toggleStore.storage,
        isLiangShenSession: () => true,
        addKeyListener: () => () => {},
        fetchImpl: (() => { postCount += 1; return Promise.resolve(okResponse(['甲指令', '乙指令', '丙指令'])) }) as unknown as typeof fetch,
      },
    )
    const tFake = makeFakeActions()
    tController.observe(facts({ turn: 1, seq: 10 }), tFake.actions, 't')
    await flushMicrotasks()
    cfg = { promptPrediction: false, predictionCandidates: 3 }
    tController.refreshConfig()
    cfg = { promptPrediction: true, predictionCandidates: 3 }
    tController.refreshConfig()
    await flushMicrotasks()
    const visibleAfterToggle = tController.getSnapshot().visible
    tController.dispose()

    // Then: unchanged config reload restored with fetch 0; changed candidate count refetched once with limit 1 and stored new signature; off->on refetched once
    expect(hSame.fetchCalls).toHaveLength(0)
    expect(hSameFake.state.draft).toBe('')
    expect(hCount.fetchCalls).toHaveLength(1)
    expect(hCount.fetchCalls[0]?.body.limit).toBe(1)
    expect(diskRecordOf(backing, 's1')?.signature).toContain('1|1|sess/m1|1|10')
    expect(postCount).toBe(2)
    expect(visibleAfterToggle).toBe(true)
  })

  it('user follow-session before projection uses persisted effectiveRoute with no empty-route POST and refetches if real model differs', async () => {
    // Given: stored candidates generated under follow route p/model-a
    const backing = makeMemoryStorage()
    const h1 = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake1 = makeFakeActions()
    h1.controller.observe(facts({ turn: 1, seq: 10, sessionModel: 'p/model-a' }), fake1.actions, 'obs-1')
    await flushMicrotasks()
    h1.controller.dispose()
    // When: rebuilt controller observes before projection arrives (sessionModel undefined), then same route arrives, then different route arrives
    const h2 = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake2 = makeFakeActions()
    h2.controller.observe(facts({ turn: 1, seq: 10, sessionModel: undefined }), fake2.actions, 'obs-1')
    await flushMicrotasks()
    const restoredBeforeProjection = h2.controller.getSnapshot().visible
    const callsBeforeProjection = h2.fetchCalls.length
    h2.controller.observe(facts({ turn: 1, seq: 10, sessionModel: 'p/model-a' }), fake2.actions, 'obs-1')
    await flushMicrotasks()
    const callsAfterSameProjection = h2.fetchCalls.length
    h2.respond(() => Promise.resolve(okResponse(['模型 B 的新建议'])))
    h2.controller.observe(facts({ turn: 1, seq: 10, sessionModel: 'p/model-b' }), fake2.actions, 'obs-1')
    await flushMicrotasks()
    // Then: persisted route matched without any POST; same projection caused no refetch; differing real model caused exactly one new POST and new candidates
    expect(restoredBeforeProjection).toBe(true)
    expect(callsBeforeProjection).toBe(0)
    expect(callsAfterSameProjection).toBe(0)
    expect(h2.fetchCalls).toHaveLength(1)
    expect(h2.controller.getSnapshot().candidates).toEqual(['模型 B 的新建议'])
    expect(diskRecordOf(backing, 's1')?.effectiveRoute).toBe('p/model-b')
    h2.controller.dispose()
  })

  it('user new turn never restores old persisted turn and corrupt or oversized localStorage still allows fresh generation', async () => {
    // Given: stored record for turn 1 and two broken storage preloads
    const backing = makeMemoryStorage()
    const h1 = makeHarness({ extraOptions: { storage: backing.storage } })
    await showLatest(h1, makeFakeActions(), 1, 10)
    h1.controller.dispose()
    const corruptStore = makeMemoryStorage('{corrupt-json')
    const hugeStore = makeMemoryStorage('x'.repeat(600 * 1024))
    // When: fresh controllers observe for the newer turn and for corrupted or oversized storage
    const hNewTurn = makeHarness({ extraOptions: { storage: backing.storage } })
    await observePersisted(hNewTurn, makeFakeActions(), { turn: 2, seq: 20 })
    const hCorrupt = makeHarness({ extraOptions: { storage: corruptStore.storage } })
    await observePersisted(hCorrupt, makeFakeActions(), { turn: 1, seq: 10 })
    const hHuge = makeHarness({ extraOptions: { storage: hugeStore.storage } })
    await observePersisted(hHuge, makeFakeActions(), { turn: 1, seq: 10 })
    // Then: new turn did not show old record and fetched once; corrupt/oversized storage degraded safely and overwrote with valid records
    expect(hNewTurn.fetchCalls).toHaveLength(1)
    expect(hNewTurn.controller.getSnapshot().turn).toBe(2)
    expect(diskRecordOf(backing, 's1')?.turn).toBe(2)
    expect(hCorrupt.fetchCalls).toHaveLength(1)
    expect(hCorrupt.controller.getSnapshot().visible).toBe(true)
    expect(diskRecordOf(corruptStore, 's1')?.visible).toBe(true)
    expect(hHuge.fetchCalls).toHaveLength(1)
    expect(hHuge.controller.getSnapshot().visible).toBe(true)
    expect(diskRecordOf(hugeStore, 's1')?.visible).toBe(true)
    hNewTurn.controller.dispose()
    hCorrupt.controller.dispose()
    hHuge.controller.dispose()
  })

  it('user pre-ready settings never clear storage or fetch and first ready refresh restores before real off on refetches', async () => {
    // Given: stored visible candidates from an enabled session and a rebuilt controller whose settings form is not yet ready (promptPrediction false)
    const backing = makeMemoryStorage()
    const h1 = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake1 = makeFakeActions()
    await observePersisted(h1, fake1, { turn: 1, seq: 10, sessionModel: 'sess/m1' })
    h1.controller.dispose()
    let ready = false
    const h2 = makeHarness({
      config: { promptPrediction: false, predictionCandidates: 3 },
      extraOptions: { storage: backing.storage, isConfigReady: () => ready },
    })
    const fake2 = makeFakeActions()
    // When: observe and refreshConfig run before settings ready with sessionModel still undefined, then settings become ready true
    h2.controller.observe(facts({ turn: 1, seq: 10, sessionModel: undefined }), fake2.actions, 'pre-ready')
    h2.controller.refreshConfig()
    await flushMicrotasks()
    const callsWhileUnready = h2.fetchCalls.length
    const visibleWhileUnready = h2.controller.getSnapshot().visible
    const recordStillOnDisk = diskRecordOf(backing, 's1')
    ready = true
    h2.setConfig({ promptPrediction: true, predictionCandidates: 3 })
    h2.controller.refreshConfig()
    await flushMicrotasks()
    const callsAfterFirstReady = h2.fetchCalls.length
    const visibleAfterFirstReady = h2.controller.getSnapshot().visible
    const candidatesAfterFirstReady = h2.controller.getSnapshot().candidates
    // When: user now genuinely toggles promptPrediction off then on inside the hydrated controller
    h2.setConfig({ promptPrediction: false, predictionCandidates: 3 })
    h2.controller.refreshConfig()
    const hiddenAfterRealOff = h2.controller.getSnapshot().visible
    h2.setConfig({ promptPrediction: true, predictionCandidates: 3 })
    h2.controller.refreshConfig()
    await flushMicrotasks()
    // Then: unready phase kept storage and sent nothing; first ready restored with fetch 0; real off/on fetched exactly one new POST
    expect(callsWhileUnready).toBe(0)
    expect(visibleWhileUnready).toBe(false)
    expect(recordStillOnDisk?.visible).toBe(true)
    expect(callsAfterFirstReady).toBe(0)
    expect(visibleAfterFirstReady).toBe(true)
    expect(candidatesAfterFirstReady).toEqual(['补充单元测试', '运行测试验证', '总结本次改动'])
    expect(hiddenAfterRealOff).toBe(false)
    expect(h2.fetchCalls).toHaveLength(1)
    expect(h2.controller.getSnapshot().visible).toBe(true)
    h2.controller.dispose()
  })

  it('user submit throwing after insertText writes no consumed tombstone and reload restores with zero POST while reentry stays blocked', async () => {
    // Given: visible stored candidates whose submit throws synchronously after insertText
    const backing = makeMemoryStorage()
    const h1 = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake1 = makeFakeActions()
    await observePersisted(h1, fake1, { turn: 1, seq: 10 })
    fake1.state.submitForceThrow = true
    // When: adopt runs with a throwing submit
    const adoptResult = h1.controller.adopt(0, { turn: 1, seq: 10 })
    const diskAfterThrow = diskRecordOf(backing, 's1')
    h1.controller.dispose()
    // When: a rebuilt controller observes the same session with same storage
    const h2 = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake2 = makeFakeActions()
    await observePersisted(h2, fake2, { turn: 1, seq: 10 })
    // Also check reentrant adopt inside submit is still blocked synchronously without extra submit
    let reentrantResult: boolean | undefined
    const backingRe = makeMemoryStorage()
    const fakeRe = makeFakeActions()
    const h3 = new PredictionClientController(
      { locale: { getLocale: () => ({ active: 'zh' }) } } as unknown as Context,
      () => ({ promptPrediction: true, predictionCandidates: 3 }),
      {
        storage: backingRe.storage,
        isLiangShenSession: () => true,
        addKeyListener: () => () => {},
        fetchImpl: (() => Promise.resolve(okResponse(['重入防护测试指令', '第二条候选指令']))) as unknown as typeof fetch,
      },
    )
    h3.observe(facts({ turn: 1, seq: 10 }), fakeRe.actions, 're')
    await flushMicrotasks()
    const baseSubmit = fakeRe.actions.submit!.bind(fakeRe.actions)
    fakeRe.actions.submit = () => {
      baseSubmit()
      reentrantResult = h3.adopt(1)
    }
    const outerResult = h3.adopt(0)
    h3.dispose()
    // Then: throwing submit returned false, left visible non-consumed disk record, reload restored fetch=0; reentrant adopt blocked during submit
    expect(adoptResult).toBe(false)
    expect(fake1.insertCalls).toHaveLength(1)
    expect(fake1.submitCalls).toEqual([])
    expect(diskAfterThrow).toMatchObject({ visible: true, dismissed: false, consumed: false })
    expect(h2.fetchCalls).toHaveLength(0)
    expect(h2.controller.getSnapshot().visible).toBe(true)
    expect(h2.controller.getSnapshot().candidates).toEqual(['补充单元测试', '运行测试验证', '总结本次改动'])
    expect(outerResult).toBe(true)
    expect(reentrantResult).toBe(false)
    expect(fakeRe.submitCalls).toHaveLength(1)
    h2.controller.dispose()
  })

  it('user ascending multi-turn observe on ready rebuild restores stored latest turn with zero POST', async () => {
    // Given: stored visible candidates for turn 10 seq 100 from a prior controller
    const backing = makeMemoryStorage()
    const original = ['核对训练进度', '整理发布说明', '检查回归结果']
    const h1 = makeHarness({ extraOptions: { storage: backing.storage, isConfigReady: () => true } })
    h1.respond(() => Promise.resolve(okResponse(original)))
    await observePersisted(h1, makeFakeActions(), { turn: 10, seq: 100 })
    h1.controller.dispose()
    // When: a rebuilt controller whose config is already ready observes older turn tails before the latest turn
    const h2 = makeHarness({ extraOptions: { storage: backing.storage, isConfigReady: () => true } })
    const fake = makeFakeActions({ draftRev: 19 })
    h2.controller.observe(facts({ turn: 1, seq: 5, draftRev: 19 }), fake.actions, 'obs-turn-1')
    h2.controller.refreshConfig()
    h2.controller.observe(facts({ turn: 3, seq: 25, draftRev: 19 }), fake.actions, 'obs-turn-3')
    const snapshotBeforeLatest = h2.controller.getSnapshot()
    h2.controller.observe(facts({ turn: 10, seq: 100, draftRev: 19 }), fake.actions, 'obs-turn-10')
    h2.controller.refreshConfig()
    await flushMicrotasks()
    // Then: older turns neither cleared storage nor requested, and latest restored exact candidates at live draftRev
    expect(snapshotBeforeLatest.visible).toBe(false)
    expect(h2.fetchCalls).toHaveLength(0)
    expect(h2.controller.getSnapshot()).toMatchObject({
      sessionId: 's1', visible: true, turn: 10, seq: 100, draftRev: 19, candidates: original,
    })
    expect(diskRecordOf(backing, 's1')).toMatchObject({ turn: 10, seq: 100, visible: true, candidates: original })
    h2.controller.dispose()
  })

  it('user shuffled multi-turn observe never hides or clears restored candidates from late older turn tails', async () => {
    // Given: stored visible candidates for turn 10 seq 100 and a rebuilt controller with ready config
    const backing = makeMemoryStorage()
    const original = ['候选甲', '候选乙', '候选丙']
    const h1 = makeHarness({ extraOptions: { storage: backing.storage } })
    h1.respond(() => Promise.resolve(okResponse(original)))
    await observePersisted(h1, makeFakeActions(), { turn: 10, seq: 100 })
    h1.controller.dispose()
    // When: turns observe in shuffled order with older tails both before and after the latest tail
    const h2 = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake = makeFakeActions()
    for (const [turn, seq] of [[4, 40], [10, 100], [2, 20], [8, 80]] as const) {
      h2.controller.observe(facts({ turn, seq }), fake.actions, 'obs-turn-' + String(turn))
    }
    h2.controller.detach('s1', 'obs-turn-4')
    h2.controller.detach('s1', 'obs-turn-2')
    h2.controller.refreshConfig()
    await flushMicrotasks()
    // Then: stored turn 10 remains visible and on disk with zero POST regardless of older tail mounts or partial detaches
    expect(h2.fetchCalls).toHaveLength(0)
    expect(h2.controller.getSnapshot()).toMatchObject({ visible: true, turn: 10, seq: 100, candidates: original })
    expect(diskRecordOf(backing, 's1')).toMatchObject({ turn: 10, visible: true, candidates: original })
    h2.controller.dispose()
  })

  it('user agents mode restores stored candidates across full track detach even while a descendant still runs', async () => {
    // Given: stored candidates generated in agents mode with history reference enabled while descendants were settled
    let childRunning = false
    const timingConfig = { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'agents' as const, predictionHistoryReference: true }
    const sessionList = {
      getSnapshot: () => ({
        byId: {
          s1: { running: false },
          child: { parentId: 's1', origin: 'subagent', running: childRunning },
        },
      }),
      subscribe: () => () => {},
    }
    const backing = makeMemoryStorage()
    const original = ['先确认子任务状态', '再看汇总结果']
    const h1 = makeHarness({ config: timingConfig, extraOptions: { storage: backing.storage, sessionList } })
    h1.respond(() => Promise.resolve(okResponse(original)))
    await observePersisted(h1, makeFakeActions(), { turn: 10, seq: 100 })
    expect(diskRecordOf(backing, 's1')?.candidates).toEqual(original)
    h1.controller.dispose()
    // When: rebuilt controller loses its last observer after older turns and re-observes with a running descendant
    childRunning = true
    const h2 = makeHarness({ config: timingConfig, extraOptions: { storage: backing.storage, sessionList } })
    const fake = makeFakeActions()
    h2.controller.observe(facts({ turn: 1, seq: 5 }), fake.actions, 'first-old')
    h2.controller.detach('s1', 'first-old')
    h2.controller.observe(facts({ turn: 3, seq: 30 }), fake.actions, 'second-old')
    h2.controller.observe(facts({ turn: 10, seq: 100 }), fake.actions, 'latest-tail')
    h2.controller.observe(facts({ turn: 2, seq: 20 }), fake.actions, 'late-old')
    await flushMicrotasks()
    // Then: exact stored candidates restored with zero POST despite running descendant and track recreation
    expect(h2.fetchCalls).toHaveLength(0)
    expect(h2.controller.getSnapshot()).toMatchObject({ visible: true, turn: 10, seq: 100, candidates: original })
    expect(diskRecordOf(backing, 's1')).toMatchObject({ turn: 10, visible: true, candidates: original })
    h2.controller.dispose()
  })

  it('user genuinely newer turn after older-turn observations clears old record and generates once', async () => {
    // Given: stored visible candidates for turn 10 seq 100
    const backing = makeMemoryStorage()
    const h1 = makeHarness({ extraOptions: { storage: backing.storage } })
    h1.respond(() => Promise.resolve(okResponse(['旧轮候选一', '旧轮候选二'])))
    await observePersisted(h1, makeFakeActions(), { turn: 10, seq: 100 })
    h1.controller.dispose()
    // When: rebuilt controller first sees an older turn 3 and then a genuinely newer turn 11
    const h2 = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake = makeFakeActions()
    h2.controller.observe(facts({ turn: 3, seq: 30 }), fake.actions, 'obs-turn-3')
    await flushMicrotasks()
    const diskAfterOlder = diskRecordOf(backing, 's1')
    h2.respond(() => Promise.resolve(okResponse(['新轮候选甲', '新轮候选乙'])))
    h2.controller.observe(facts({ turn: 11, seq: 110 }), fake.actions, 'obs-turn-11')
    await flushMicrotasks()
    // Then: older turn left turn 10 untouched while newer turn 11 replaced it with exactly one request
    expect(diskAfterOlder).toMatchObject({ turn: 10, visible: true, candidates: ['旧轮候选一', '旧轮候选二'] })
    expect(h2.fetchCalls).toHaveLength(1)
    expect(h2.controller.getSnapshot()).toMatchObject({ visible: true, turn: 11, seq: 110, candidates: ['新轮候选甲', '新轮候选乙'] })
    expect(diskRecordOf(backing, 's1')).toMatchObject({ turn: 11, seq: 110, visible: true, candidates: ['新轮候选甲', '新轮候选乙'] })
    h2.controller.dispose()
  })
})

describe('prediction local feedback and history config client contract', () => {
  it('user dismiss and adopt record workspace feedback without refetch and send bounded same-workspace feedback next turn', async () => {
    // Given: shared storage with workspace /ws/a and a controller producing visible candidates
    const backing = makeMemoryStorage()
    const h = makeHarness({ extraOptions: { storage: backing.storage } })
    const fake = makeFakeActions()
    await observePersisted(h, fake, { turn: 1, seq: 10, workingDirectory: '/ws/a' })
    const group1 = h.controller.getSnapshot().candidates
    // When: dismissing the visible group then starting a new turn in the same workspace
    const dismissResult = h.controller.dismiss()
    await flushMicrotasks()
    const callsAfterDismiss = h.fetchCalls.length
    h.respond(() => Promise.resolve(okResponse(['把导出加上CSV选项', '修复导出列宽问题', '补充导出边界测试'])))
    await observePersisted(h, fake, { turn: 2, seq: 20, workingDirectory: '/ws/a' })
    const adoptResult = h.controller.adopt(1, { turn: 2, seq: 20 })
    const fb = new PredictionFeedbackStore({ storage: backing.storage }).select('/ws/a')
    const turn2Feedback = h.fetchCalls[1]?.body.feedback
    h.setConfig({ promptPrediction: true, predictionCandidates: 2 })
    h.controller.refreshConfig()
    const feedbackAfterConfigChange = new PredictionFeedbackStore({ storage: backing.storage }).select('/ws/a')
    // Then: dismiss wrote group dismissed tombstone without immediate refetch, adopt recorded only chosen candidate, config change kept feedback
    expect(dismissResult).toBe(true)
    expect(group1).toHaveLength(3)
    expect(callsAfterDismiss).toBe(1)
    expect(h.fetchCalls).toHaveLength(2)
    expect(turn2Feedback?.adopted).toEqual([])
    expect(turn2Feedback?.dismissed).toHaveLength(3)
    expect(turn2Feedback?.dismissed).toEqual(expect.arrayContaining([...group1]))
    expect(turn2Feedback?.adopted.length ?? 0).toBeLessThanOrEqual(4)
    expect((turn2Feedback?.dismissed ?? []).every(item => item.length <= 200)).toBe(true)
    expect(adoptResult).toBe(true)
    expect(fake.submitCalls).toEqual(['修复导出列宽问题'])
    expect(fb.adopted).toEqual(['修复导出列宽问题'])
    expect(fb.dismissed).not.toContain('把导出加上CSV选项')
    expect(fb.dismissed).not.toContain('补充导出边界测试')
    expect(diskRecordOf(backing, 's1')).toBeUndefined()
    expect(feedbackAfterConfigChange.adopted).toEqual(['修复导出列宽问题'])
    expect(backing.map.has(PREDICTION_FEEDBACK_STORAGE_KEY)).toBe(true)
    h.controller.dispose()
  })

  it('user never sends or records cross-workspace or missing-workspace feedback and never breaks v1 candidate storage', async () => {
    // Given: pre-existing /ws/a feedback in a shared localStorage backing
    const backingB = makeMemoryStorage()
    const backingNone = makeMemoryStorage()
    new PredictionFeedbackStore({ storage: backingB.storage }).recordAdopted('/ws/a', 's-other', '工作区A专属历史候选')
    new PredictionFeedbackStore({ storage: backingNone.storage }).recordAdopted('/ws/a', 's-other', '工作区A专属历史候选')
    const hB = makeHarness({ extraOptions: { storage: backingB.storage } })
    const hNone = makeHarness({ extraOptions: { storage: backingNone.storage } })
    const fakeB = makeFakeActions()
    const fakeNone = makeFakeActions()
    // When: predicting and adopting in /ws/b and with unknown workspace
    await observePersisted(hB, fakeB, { sessionId: 's-b', turn: 1, seq: 10, workingDirectory: '/ws/b' })
    await observePersisted(hNone, fakeNone, { sessionId: 's-none', turn: 1, seq: 10, workingDirectory: undefined })
    const noneBody = hNone.fetchCalls[0]?.body
    const adoptNone = hNone.controller.adopt(0)
    // Then: /ws/b receives empty feedback, missing workspace omits feedback and records nothing, v1 candidate records still persist
    expect(hB.fetchCalls[0]?.body.feedback).toEqual({ adopted: [], dismissed: [] })
    expect(noneBody !== undefined && Object.hasOwn(noneBody, 'feedback')).toBe(false)
    expect(adoptNone).toBe(true)
    expect(new PredictionFeedbackStore({ storage: backingNone.storage }).list()).toHaveLength(1)
    expect(diskRecordOf(backingNone, 's-none')?.consumed).toBe(true)
    expect(diskRecordOf(backingB, 's-b')?.visible).toBe(true)
    hB.controller.dispose()
    hNone.controller.dispose()
  })

  it('user toggling historyReference invalidates candidates after hydration while same-config reload and first-ready restore with zero POST', async () => {
    // Given: stored candidates produced with historyReference false
    const backing = makeMemoryStorage()
    const h1 = makeHarness({ config: { promptPrediction: true, predictionCandidates: 3, predictionHistoryReference: false }, extraOptions: { storage: backing.storage } })
    const fake1 = makeFakeActions()
    await observePersisted(h1, fake1, { turn: 1, seq: 10, workingDirectory: '/ws/a' })
    const savedSig = diskRecordOf(backing, 's1')?.signature
    const initialCallsH1 = h1.fetchCalls.length
    // When: reloading with same config, then toggling historyReference to true inside the hydrated controller
    const hReload = makeHarness({ config: { promptPrediction: true, predictionCandidates: 3, predictionHistoryReference: false }, extraOptions: { storage: backing.storage } })
    const fakeReload = makeFakeActions()
    await observePersisted(hReload, fakeReload, { turn: 1, seq: 10, workingDirectory: '/ws/a' })
    const reloadCalls = hReload.fetchCalls.length
    const reloadVisible = hReload.controller.getSnapshot().visible
    h1.setConfig({ promptPrediction: true, predictionCandidates: 3, predictionHistoryReference: true })
    h1.controller.refreshConfig()
    await flushMicrotasks()
    const sigAfterToggle = diskRecordOf(backing, 's1')?.signature
    // Given: a separate unready controller seeing default false before hydration completes
    let ready = false
    const hHyd = makeHarness({ config: { promptPrediction: false, predictionCandidates: 3, predictionHistoryReference: false }, extraOptions: { storage: backing.storage, isConfigReady: () => ready } })
    const fakeHyd = makeFakeActions()
    hHyd.controller.observe(facts({ turn: 1, seq: 10, draftRev: fakeHyd.state.draftRev }), fakeHyd.actions, 'hyd-pre')
    await flushMicrotasks()
    const callsBeforeReady = hHyd.fetchCalls.length
    ready = true
    hHyd.setConfig({ promptPrediction: true, predictionCandidates: 3, predictionHistoryReference: true })
    hHyd.controller.refreshConfig()
    await flushMicrotasks()
    // Then: reload restored 0 POST, toggle sent a new POST with changed signature, and first-ready hydration restored without clearing or POST
    expect(initialCallsH1).toBe(1)
    expect(savedSig?.endsWith('|0|turn')).toBe(true)
    expect(reloadCalls).toBe(0)
    expect(reloadVisible).toBe(true)
    expect(h1.fetchCalls).toHaveLength(2)
    expect(sigAfterToggle?.endsWith('|1|turn')).toBe(true)
    expect(callsBeforeReady).toBe(0)
    expect(hHyd.fetchCalls).toHaveLength(0)
    expect(hHyd.controller.getSnapshot().visible).toBe(true)
    h1.controller.dispose()
    hReload.controller.dispose()
    hHyd.controller.dispose()
  })
})

describe('prediction generation timing', () => {
  it('user waits for nested descendants only and ignores unrelated running sessions', async () => {
    // Given: a root session with a nested running descendant and an unrelated running session
    let snapshot = {
      byId: {
        s1: { running: false },
        child: { parentId: 's1', origin: 'subagent', running: false },
        grandchild: { parentId: 'child', origin: 'subagent', running: true },
        unrelated: { running: true },
      },
    }
    const listeners = new Set<() => void>()
    const sessionList = {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }
    const h = makeHarness({
      config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'agents' },
      extraOptions: { sessionList },
    })
    const fake = makeFakeActions()
    // When: the root turn completes before its grandchild
    h.controller.observe(facts(), fake.actions)
    await flushMicrotasks()
    const callsWhileGrandchildRuns = h.fetchCalls.length
    // When: the last descendant settles through the official list subscription
    snapshot = { byId: { ...snapshot.byId, grandchild: { parentId: 'child', origin: 'subagent', running: false } } }
    for (const listener of listeners) listener()
    await flushMicrotasks()
    // Then: no early request occurs and exactly one request follows final settlement
    expect(callsWhileGrandchildRuns).toBe(0)
    expect(h.fetchCalls).toHaveLength(1)
    expect(h.controller.getSnapshot().visible).toBe(true)
    expect(listeners.size).toBe(1)
    h.controller.dispose()
    expect(listeners.size).toBe(0)
  })

  it('user descendant traversal handles cycles and unrelated branches without blocking', () => {
    // Given: unrelated running rows and a cycle outside the root ancestry
    const snapshot = {
      byId: {
        s1: { running: false },
        child: { parentId: 's1', origin: 'subagent', running: false },
        fork: { parentId: 's1', origin: 'fork', running: true },
        legacyFork: { parentId: 's1', running: true },
        other: { parentId: 'cycle-a', origin: 'subagent', running: true },
        'cycle-a': { parentId: 'cycle-b', origin: 'subagent', running: false },
        'cycle-b': { parentId: 'cycle-a', origin: 'subagent', running: false },
      },
    }
    // When: descendants are evaluated before and after the child starts running
    // Then: only the root branch controls the wait and cycles terminate
    expect(hasRunningPredictionDescendant(snapshot, 's1')).toBe(false)
    expect(hasRunningPredictionDescendant({ byId: { ...snapshot.byId, child: { parentId: 's1', origin: 'subagent', running: true } } }, 's1')).toBe(true)
    expect(hasRunningPredictionDescendant(snapshot, 'missing')).toBe(false)
  })

  it('user descendant mode fails closed when the official session list is unavailable', async () => {
    // Given: descendant timing without the official list service
    const h = makeHarness({ config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'agents' } })
    const fake = makeFakeActions()
    // When: a completed turn is observed
    h.controller.observe(facts(), fake.actions)
    await flushMicrotasks()
    // Then: the feature waits instead of pretending there are no running descendants
    expect(h.fetchCalls).toHaveLength(0)
    expect(h.controller.getSnapshot().visible).toBe(false)
    h.controller.dispose()
  })

  it('user late descendant start aborts early work and final settlement retries once', async () => {
    // Given: an agents-mode request that starts while no descendant is listed, plus an unrelated running fork
    let snapshot = {
      byId: {
        s1: { running: false },
        fork: { parentId: 's1', origin: 'fork', running: true },
      },
    }
    const listeners = new Set<() => void>()
    const sessionList = {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    }
    const h = makeHarness({ config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'agents' }, extraOptions: { sessionList } })
    const first = Promise.withResolvers<Response>()
    h.respond(() => first.promise)
    const fake = makeFakeActions()
    h.controller.observe(facts(), fake.actions)
    const firstSignal = h.fetchCalls[0]?.signal
    // When: a real subagent appears after the early request started
    snapshot = { byId: { ...snapshot.byId, child: { parentId: 's1', origin: 'subagent', running: true } } }
    for (const listener of listeners) listener()
    const aborted = firstSignal?.aborted
    first.resolve(okResponse(['过期候选']))
    await flushMicrotasks()
    // When: the child settles and the late first response has already been ignored
    h.respond(() => Promise.resolve(okResponse(['最终候选'])))
    snapshot = { byId: { ...snapshot.byId, child: { parentId: 's1', origin: 'subagent', running: false } } }
    for (const listener of listeners) listener()
    await flushMicrotasks()
    // Then: ordinary forks never blocked the first call, late child start aborted it, and settlement issued one fresh call
    expect(h.fetchCalls).toHaveLength(2)
    expect(aborted).toBe(true)
    expect(h.controller.getSnapshot().candidates).toEqual(['最终候选'])
    h.controller.dispose()
  })

  it('user manual mode never auto-requests and regenerates only after another click', async () => {
    // Given: manual timing with a completed latest turn
    const h = makeHarness({ config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'manual' } })
    const fake = makeFakeActions()
    h.controller.observe(facts(), fake.actions)
    await flushMicrotasks()
    const ready = h.controller.getSnapshot()
    // When: the user explicitly requests, dismisses, and requests again
    const started = h.controller.request('s1')
    const pending = h.controller.getSnapshot().pending
    await flushMicrotasks()
    const generated = h.controller.getSnapshot()
    const dismissed = h.controller.dismiss()
    const afterDismiss = h.controller.getSnapshot()
    await flushMicrotasks()
    const callsAfterDismiss = h.fetchCalls.length
    const restarted = h.controller.request('s1')
    await flushMicrotasks()
    // Then: every request is click-driven and dismissing never causes an automatic retry
    expect(ready).toMatchObject({ manual: true, pending: false, visible: false, turn: 1, seq: 10 })
    expect(started).toBe(true)
    expect(pending).toBe(true)
    expect(generated.visible).toBe(true)
    expect(dismissed).toBe(true)
    expect(afterDismiss).toMatchObject({ manual: true, visible: false })
    expect(callsAfterDismiss).toBe(1)
    expect(restarted).toBe(true)
    expect(h.fetchCalls).toHaveLength(2)
    expect(fake.submitCalls).toEqual([])
    h.controller.dispose()
  })

  it('user manual empty result restores the action without automatic retry', async () => {
    // Given: manual timing and an empty but successful Host response
    const h = makeHarness({ config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'manual' } })
    h.respond(() => Promise.resolve(okResponse([])))
    const fake = makeFakeActions()
    h.controller.observe(facts(), fake.actions)
    // When: one click returns no grounded candidates and subsequent refreshes occur
    h.controller.request('s1')
    await flushMicrotasks()
    const empty = h.controller.getSnapshot()
    h.controller.refreshConfig()
    await flushMicrotasks()
    // Then: pending clears and no retry occurs without a new click
    expect(empty).toMatchObject({ manual: true, pending: false, visible: false })
    expect(h.fetchCalls).toHaveLength(1)
    h.controller.dispose()
  })

  it('user manual mode restores persisted visible candidates with zero POST and keeps dismiss non-automatic', async () => {
    // Given: manual timing where one click generated and persisted visible candidates
    const backing = makeMemoryStorage()
    const config = { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'manual' as const }
    const h1 = makeHarness({ config, extraOptions: { storage: backing.storage } })
    const fake1 = makeFakeActions()
    h1.controller.observe(facts(), fake1.actions, 'm1')
    h1.controller.request('s1')
    await flushMicrotasks()
    expect(h1.controller.getSnapshot().visible).toBe(true)
    h1.controller.dispose()
    // When: rebuilt manual controller observes the same turn, refreshes, and dismisses
    const h2 = makeHarness({ config, extraOptions: { storage: backing.storage } })
    const fake2 = makeFakeActions({ draftRev: 9 })
    h2.controller.observe(facts({ draftRev: 9 }), fake2.actions, 'm2')
    h2.controller.refreshConfig()
    await flushMicrotasks()
    const restored = h2.controller.getSnapshot()
    const callsAfterRestore = h2.fetchCalls.length
    const dismissed = h2.controller.dismiss()
    await flushMicrotasks()
    // Then: reload restored candidates directly without POST; dismiss showed the action again without retry
    expect(restored).toMatchObject({ visible: true, turn: 1, seq: 10, draftRev: 9, candidates: ['补充单元测试', '运行测试验证', '总结本次改动'] })
    expect(restored.manual).toBeUndefined()
    expect(callsAfterRestore).toBe(0)
    expect(dismissed).toBe(true)
    expect(h2.controller.getSnapshot()).toMatchObject({ manual: true, visible: false })
    expect(h2.fetchCalls).toHaveLength(0)
    expect(diskRecordOf(backing, 's1')).toMatchObject({ visible: false, dismissed: true, consumed: false })
    // And: a further rebuild after manual dismiss never resurrects candidates or sends a POST
    const h3 = makeHarness({ config, extraOptions: { storage: backing.storage } })
    h3.controller.observe(facts(), makeFakeActions().actions, 'm3')
    await flushMicrotasks()
    expect(h3.controller.getSnapshot()).toMatchObject({ manual: true, visible: false, candidates: [] })
    expect(h3.fetchCalls).toHaveLength(0)
    h2.controller.dispose()
    h3.controller.dispose()
  })

  it('user manual mode restored candidates can be adopted directly with consumed tombstone and zero POST', async () => {
    // Given: manual candidates persisted by an explicit click on one controller
    const backing = makeMemoryStorage()
    const config = { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'manual' as const }
    const h1 = makeHarness({ config, extraOptions: { storage: backing.storage } })
    h1.controller.observe(facts(), makeFakeActions().actions, 'seed')
    h1.controller.request('s1')
    await flushMicrotasks()
    h1.controller.dispose()
    // When: rebuilt manual controller restores them and the user adopts index 1
    const h2 = makeHarness({ config, extraOptions: { storage: backing.storage } })
    const fake2 = makeFakeActions({ draftRev: 12 })
    h2.controller.observe(facts({ draftRev: 12 }), fake2.actions, 'restored-manual')
    await flushMicrotasks()
    const adoptOk = h2.controller.adopt(1, { turn: 1, seq: 10 })
    await flushMicrotasks()
    // Then: adoption inserted and submitted once, persisted consumed, and never called prediction POST
    expect(adoptOk).toBe(true)
    expect(fake2.submitCalls).toEqual(['运行测试验证'])
    expect(diskRecordOf(backing, 's1')).toMatchObject({ visible: false, dismissed: false, consumed: true })
    expect(h2.fetchCalls).toHaveLength(0)
    h2.controller.dispose()
  })
})

function makeSessionListFake(initial: PredictionSessionListSnapshot) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const store: PredictionSessionListStore = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    store,
    set(next: PredictionSessionListSnapshot) {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

function makeJobRosterFake(initial: Record<string, PredictionJobRosterSnapshot> = {}) {
  const snapshots: Record<string, PredictionJobRosterSnapshot> = { ...initial }
  const listeners = new Set<() => void>()
  const watched: string[] = []
  const released: string[] = []
  const roster: PredictionJobRosterLike = {
    getSnapshot: sessionId => snapshots[sessionId],
    watch: (sessionId) => {
      watched.push(sessionId)
      let active = true
      return () => {
        if (!active) return
        active = false
        released.push(sessionId)
      }
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    roster,
    watched,
    released,
    listeners,
    emit(sessionId: string, snapshot: PredictionJobRosterSnapshot) {
      snapshots[sessionId] = snapshot
      for (const listener of [...listeners]) listener()
    },
  }
}

describe('prediction agentsJobs timing', () => {
  it('user waits for the first job roster frame before generating when no background jobs exist', async () => {
    // Given: no running descendants and a job roster that has not delivered its baseline yet
    const sessions = makeSessionListFake({ byId: { s1: { running: false } } })
    const jobs = makeJobRosterFake()
    const h = makeHarness({
      config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'agentsJobs' },
      extraOptions: { sessionList: sessions.store, jobRoster: jobs.roster },
    })
    const fake = makeFakeActions()
    // When: a qualifying reply arrives before the job baseline and then an empty baseline arrives
    h.controller.observe(facts(), fake.actions)
    await flushMicrotasks()
    const beforeBaseline = { calls: h.fetchCalls.length, visible: h.controller.getSnapshot().visible }
    jobs.emit('s1', { ready: true, jobs: [] })
    await flushMicrotasks()
    // Then: baseline absence blocks and the explicit empty roster releases exactly one request
    expect(beforeBaseline).toEqual({ calls: 0, visible: false })
    expect(jobs.watched).toEqual(['s1'])
    expect(h.fetchCalls).toHaveLength(1)
    expect(h.controller.getSnapshot().visible).toBe(true)
    h.controller.dispose()
    expect(jobs.released).toEqual(['s1'])
  })

  it('user requires both the subagent tree and owned background jobs to settle before generating', async () => {
    // Given: a running subagent descendant and a running background job owned by the session
    const sessions = makeSessionListFake({
      byId: {
        s1: { running: false },
        child: { parentId: 's1', origin: 'subagent', running: true },
      },
    })
    const jobs = makeJobRosterFake({
      s1: { ready: true, jobs: [{ owner: 's1', status: 'running' }] },
    })
    const h = makeHarness({
      config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'agentsJobs' },
      extraOptions: { sessionList: sessions.store, jobRoster: jobs.roster },
    })
    const fake = makeFakeActions()
    h.controller.observe(facts(), fake.actions)
    // When: only the background job finishes while the subagent still runs
    jobs.emit('s1', { ready: true, jobs: [{ owner: 's1', status: 'completed' }] })
    await flushMicrotasks()
    const afterJobOnly = h.fetchCalls.length
    // When: the subagent tree also settles
    sessions.set({ byId: { s1: { running: false }, child: { parentId: 's1', origin: 'subagent', running: false } } })
    await flushMicrotasks()
    // Then: neither condition alone triggers and only the final remaining settlement generates once
    expect(afterJobOnly).toBe(0)
    expect(h.fetchCalls).toHaveLength(1)
    expect(h.controller.getSnapshot()).toMatchObject({ visible: true, sessionId: 's1', turn: 1, seq: 10 })
    h.controller.dispose()
  })

  it('user keeps waiting on stopping jobs and unblocks once they reach killed or failed settlement', async () => {
    // Given: background jobs in stopping and failed terminal-adjacent states
    const sessions = makeSessionListFake({ byId: { s1: { running: false } } })
    const jobs = makeJobRosterFake({
      s1: { ready: true, jobs: [{ owner: 's1', status: 'stopping' }] },
    })
    const h = makeHarness({
      config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'agentsJobs' },
      extraOptions: { sessionList: sessions.store, jobRoster: jobs.roster },
    })
    const fake = makeFakeActions()
    h.controller.observe(facts(), fake.actions)
    await flushMicrotasks()
    const whileStopping = h.fetchCalls.length
    // When: the job is cancelled and the roster reports killed settlement
    jobs.emit('s1', { ready: true, jobs: [{ owner: 's1', status: 'killed' }] })
    await flushMicrotasks()
    // Then: stopping holds the gate and killed settlement releases it without waiting for exit zero
    expect(whileStopping).toBe(0)
    expect(h.fetchCalls).toHaveLength(1)
    expect(h.controller.getSnapshot().visible).toBe(true)
    h.controller.dispose()
  })

  it('user ignores unowned foreign and attached running jobs in the visible job roster', async () => {
    // Given: a visible roster carrying unowned, foreign-owned, and attached foreground jobs
    const sessions = makeSessionListFake({ byId: { s1: { running: false } } })
    const jobs = makeJobRosterFake({
      s1: {
        ready: true,
        jobs: [
          { status: 'running' },
          { owner: 'other-session', status: 'running' },
          { owner: 's1', status: 'running', attached: true },
          { owner: 's1', status: 'failed' },
        ],
      },
    })
    const h = makeHarness({
      config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'agentsJobs' },
      extraOptions: { sessionList: sessions.store, jobRoster: jobs.roster },
    })
    // When: a qualifying reply is observed
    h.controller.observe(facts(), makeFakeActions().actions)
    await flushMicrotasks()
    // Then: only this session's detached live jobs gate generation
    expect(h.fetchCalls).toHaveLength(1)
    expect(h.controller.getSnapshot().visible).toBe(true)
    h.controller.dispose()
  })

  it('user late background job start aborts in-flight work and retries once after settlement', async () => {
    // Given: an agentsJobs request that began after an empty ready roster
    const sessions = makeSessionListFake({ byId: { s1: { running: false } } })
    const jobs = makeJobRosterFake({ s1: { ready: true, jobs: [] } })
    const h = makeHarness({
      config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'agentsJobs' },
      extraOptions: { sessionList: sessions.store, jobRoster: jobs.roster },
    })
    const first = Promise.withResolvers<Response>()
    h.respond(() => first.promise)
    h.controller.observe(facts(), makeFakeActions().actions)
    const firstSignal = h.fetchCalls[0]?.signal
    // When: a new background job starts before the first response arrives
    jobs.emit('s1', { ready: true, jobs: [{ owner: 's1', status: 'running' }] })
    first.resolve(okResponse(['过期候选']))
    await flushMicrotasks()
    const hiddenWhileJobRuns = h.controller.getSnapshot().visible
    // When: the background job settles afterwards
    h.respond(() => Promise.resolve(okResponse(['后台完成后的建议'])))
    jobs.emit('s1', { ready: true, jobs: [{ owner: 's1', status: 'completed' }] })
    await flushMicrotasks()
    // Then: the stale response is discarded and exactly one fresh request supplies visible candidates
    expect(firstSignal?.aborted).toBe(true)
    expect(hiddenWhileJobRuns).toBe(false)
    expect(h.fetchCalls).toHaveLength(2)
    expect(h.controller.getSnapshot()).toMatchObject({ visible: true, candidates: ['后台完成后的建议'] })
    h.controller.dispose()
  })

  it('user agentsJobs timing fails closed while the official job roster service is unavailable', async () => {
    // Given: descendant session list present but no job roster service attached
    const sessions = makeSessionListFake({ byId: { s1: { running: false } } })
    const h = makeHarness({
      config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'agentsJobs' },
      extraOptions: { sessionList: sessions.store },
    })
    // When: a qualifying reply is observed and later config refresh runs
    h.controller.observe(facts(), makeFakeActions().actions)
    h.controller.refreshConfig()
    await flushMicrotasks()
    // Then: no speculative request is issued without job state
    expect(h.fetchCalls).toHaveLength(0)
    expect(h.controller.getSnapshot().visible).toBe(false)
    h.controller.dispose()
  })

  it('user switching timing or detaching releases job watches and late roster attachment reopens them', async () => {
    // Given: an agentsJobs session initially blocked by a running owned background job
    const sessions = makeSessionListFake({ byId: { s1: { running: false } } })
    const jobs = makeJobRosterFake({
      s1: { ready: true, jobs: [{ owner: 's1', status: 'running' }] },
    })
    const config = { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'agentsJobs' as const }
    const h = makeHarness({ config, extraOptions: { sessionList: sessions.store, jobRoster: jobs.roster } })
    h.controller.observe(facts(), makeFakeActions().actions)
    await flushMicrotasks()
    // When: timing switches to turn mode, then back to agentsJobs, and the session detaches
    h.setConfig({ ...config, predictionTiming: 'turn' })
    h.controller.refreshConfig()
    await flushMicrotasks()
    const callsInTurnMode = h.fetchCalls.length
    const visibleInTurnMode = h.controller.getSnapshot().visible
    h.setConfig(config)
    h.controller.refreshConfig()
    h.controller.detach('s1')
    // Then: turn mode neither watches jobs nor blocks on them, and detach releases the later watch
    expect(callsInTurnMode).toBe(1)
    expect(visibleInTurnMode).toBe(true)
    expect(jobs.watched).toEqual(['s1', 's1'])
    expect(jobs.released).toEqual(['s1', 's1'])
    expect(jobs.listeners.size).toBe(1)
    h.controller.dispose()
    expect(jobs.listeners.size).toBe(0)

    // Given: a fresh controller that starts without a job roster (late remote:job mount)
    const lateJobs = makeJobRosterFake({ s1: { ready: true, jobs: [] } })
    const late = makeHarness({ config, extraOptions: { sessionList: sessions.store } })
    late.controller.observe(facts(), makeFakeActions().actions)
    const beforeAttach = late.fetchCalls.length
    // When: the official job roster attaches and later detaches through its cleanup callback
    const detachRoster = late.controller.attachJobRoster(lateJobs.roster)
    await flushMicrotasks()
    const afterAttachCalls = late.fetchCalls.length
    const afterAttachVisible = late.controller.getSnapshot().visible
    detachRoster()
    // Then: attachment starts watches and detachment unsubscribes cleanly
    expect(beforeAttach).toBe(0)
    expect(afterAttachCalls).toBe(1)
    expect(afterAttachVisible).toBe(true)
    expect(lateJobs.listeners.size).toBe(0)
    expect(lateJobs.released).toEqual(['s1'])
    late.controller.dispose()
  })
})

describe('prediction cold-start auto retry and one-click retry prompt', () => {
  it('user turn timing auto retries once after backoff on empty result and never loops', async () => {
    // Given: fake timers and a first empty response followed by non-empty candidates
    vi.useFakeTimers()
    const h = makeHarness({ config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'turn' } })
    try {
      h.respond(() => h.fetchCalls.length <= 1 ? Promise.resolve(okResponse([])) : Promise.resolve(okResponse(['冷启动恢复建议'])))
      const fake = makeFakeActions()
      // When: turn 1 fails empty, partial backoff elapses, full backoff elapses, and more time passes
      h.controller.observe(facts(), fake.actions)
      await flushMicrotasks()
      const afterFirstEmpty = { calls: h.fetchCalls.length, visible: h.controller.getSnapshot().visible, retry: h.controller.getSnapshot().retry }
      await vi.advanceTimersByTimeAsync(PREDICTION_RETRY_DELAY_MS - 1)
      const beforeBackoffEnds = h.fetchCalls.length
      await vi.advanceTimersByTimeAsync(1)
      await flushMicrotasks()
      const afterRetrySuccess = { ...h.controller.getSnapshot() }
      await vi.advanceTimersByTimeAsync(30_000)
      await flushMicrotasks()
      // Then: one automatic retry fires after the 2s backoff and never loops after succeeding
      expect(PREDICTION_MAX_AUTO_RETRIES).toBe(1)
      expect(PREDICTION_RETRY_DELAY_MS).toBe(2_000)
      expect(afterFirstEmpty).toEqual({ calls: 1, visible: false, retry: undefined })
      expect(beforeBackoffEnds).toBe(1)
      expect(afterRetrySuccess.visible).toBe(true)
      expect(afterRetrySuccess.candidates).toEqual(['冷启动恢复建议'])
      expect(afterRetrySuccess.retry).toBeUndefined()
      expect(h.fetchCalls).toHaveLength(2)
    } finally {
      h.controller.dispose()
      vi.useRealTimers()
    }
  })

  it('user exhausted auto retries show one-click retry that starts a fresh request without page reload', async () => {
    // Given: HTTP 500 on attempt 1, non-ok payload on attempt 2, and success once the user clicks retry
    vi.useFakeTimers()
    const h = makeHarness({ config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'turn' } })
    try {
      h.respond(() => {
        if (h.fetchCalls.length === 1) return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) } as unknown as Response)
        if (h.fetchCalls.length === 2) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: false, error: 'internal_error' }) } as unknown as Response)
        return Promise.resolve(okResponse(['手动重试候选']))
      })
      const fake = makeFakeActions()
      h.controller.observe(facts(), fake.actions)
      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(PREDICTION_RETRY_DELAY_MS)
      await flushMicrotasks()
      const exhausted = { ...h.controller.getSnapshot() }
      // When: repeated observations and extra time pass without clicking, then the user triggers retry explicitly
      h.controller.observe(facts(), fake.actions)
      h.controller.refreshConfig()
      await vi.advanceTimersByTimeAsync(60_000)
      await flushMicrotasks()
      const afterIdleTime = h.fetchCalls.length
      const clicked = h.controller.request('s1')
      const pendingRetry = { ...h.controller.getSnapshot() }
      await flushMicrotasks()
      // Then: auto retries stop at two total attempts, retry UI appears, and one click recovers candidates in place
      expect(exhausted).toMatchObject({ retry: true, visible: false })
      expect(exhausted.pending).toBe(false)
      expect(afterIdleTime).toBe(2)
      expect(clicked).toBe(true)
      expect(pendingRetry).toMatchObject({ retry: true, pending: true })
      expect(h.controller.getSnapshot().visible).toBe(true)
      expect(h.controller.getSnapshot().candidates).toEqual(['手动重试候选'])
      expect(h.fetchCalls).toHaveLength(3)
    } finally {
      h.controller.dispose()
      vi.useRealTimers()
    }
  })

  it('user editing the draft or disposing cancels a pending auto retry timer completely', async () => {
    // Given: an empty first response that scheduled an auto retry under fake timers
    vi.useFakeTimers()
    const h = makeHarness({ config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'turn' } })
    const h2 = makeHarness({ config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'turn' } })
    try {
      h.respond(() => Promise.resolve(okResponse([])))
      const fake = makeFakeActions()
      h.controller.observe(facts(), fake.actions)
      await flushMicrotasks()
      const callsBeforeDraftEdit = h.fetchCalls.length
      // When: the user types into the composer before the retry delay elapses and later time passes
      h.controller.observe(facts({ draft: '用户开始输入', draftRev: 6 }), fake.actions)
      const timersAfterDraftEdit = vi.getTimerCount()
      await vi.advanceTimersByTimeAsync(10_000)
      await flushMicrotasks()

      h2.respond(() => Promise.resolve(okResponse([])))
      h2.controller.observe(facts(), makeFakeActions().actions)
      await flushMicrotasks()
      h2.controller.dispose()
      const timersAfterDispose = vi.getTimerCount()
      await vi.advanceTimersByTimeAsync(10_000)
      // Then: both pending retry timers are cleared immediately and neither issues a delayed request
      expect(callsBeforeDraftEdit).toBe(1)
      expect(timersAfterDraftEdit).toBe(0)
      expect(h.fetchCalls).toHaveLength(1)
      expect(timersAfterDispose).toBe(0)
      expect(h2.fetchCalls).toHaveLength(1)
    } finally {
      h.controller.dispose()
      h2.controller.dispose()
      vi.useRealTimers()
    }
  })

  it('user agentsJobs auto retry respects a background job that starts during the retry backoff', async () => {
    // Given: agentsJobs mode where attempt 1 fails empty while no job is running, then a background job starts during backoff
    vi.useFakeTimers()
    const sessions = makeSessionListFake({ byId: { s1: { running: false } } })
    const jobs = makeJobRosterFake({ s1: { ready: true, jobs: [] } })
    const h = makeHarness({
      config: { promptPrediction: true, predictionCandidates: 3, predictionTiming: 'agentsJobs' },
      extraOptions: { sessionList: sessions.store, jobRoster: jobs.roster },
    })
    try {
      h.respond(() => h.fetchCalls.length <= 1 ? Promise.resolve(okResponse([])) : Promise.resolve(okResponse(['后台完成后的建议'])))
      const fake = makeFakeActions()
      h.controller.observe(facts(), fake.actions)
      await flushMicrotasks()
      jobs.emit('s1', { ready: true, jobs: [{ owner: 's1', status: 'running' }] })
      await vi.advanceTimersByTimeAsync(10_000)
      await flushMicrotasks()
      const callsWhileJobRuns = h.fetchCalls.length
      // When: the background job settles afterwards
      jobs.emit('s1', { ready: true, jobs: [{ owner: 's1', status: 'completed' }] })
      await flushMicrotasks()
      // Then: backoff timer is cancelled when the job starts and generation waits for job settlement
      expect(callsWhileJobRuns).toBe(1)
      expect(h.fetchCalls).toHaveLength(2)
      expect(h.controller.getSnapshot().candidates).toEqual(['后台完成后的建议'])
    } finally {
      h.controller.dispose()
      vi.useRealTimers()
    }
  })
})
