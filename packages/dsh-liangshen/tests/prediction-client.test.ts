import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PREDICTION_CLIENT_ROUTE, PREDICTION_SLOT_ID } from '../src/core/prediction.ts'
import {
  PredictionClientController,
  installPredictionClient,
  type PredictionInputActionsLike,
  type PredictionInputFacts,
  type PredictionClientOptions,
  type TokenSpanLike,
} from '../src/client/prediction.ts'

interface FakeEditorState {
  draft: string
  draftRev: number
  phase: string
  attachmentIds: string[]
  chipTokens: string[]
  insertForceFalse: boolean
}

function makeFakeActions(initial: Partial<FakeEditorState> = {}) {
  const state: FakeEditorState = {
    draft: '',
    draftRev: 5,
    phase: 'plain',
    attachmentIds: ['file-1'],
    chipTokens: [],
    insertForceFalse: false,
    ...initial,
  }
  const insertCalls: { text: string; span: TokenSpanLike }[] = []
  const setDraftCalls: string[] = []
  const submitCalls: number[] = []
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
      submitCalls.push(state.draftRev)
    },
  }
  return { actions, state, insertCalls, setDraftCalls, submitCalls }
}

interface FetchCallRecord {
  url: string
  init: RequestInit
  body: { sessionId?: string; draftRev?: number; limit?: number }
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
    ...overrides,
  }
}

function makeHarness(options: {
  config?: { promptPrediction: boolean; predictionCandidates: number }
  extraOptions?: Omit<PredictionClientOptions, 'fetchImpl'>
} = {}) {
  let config = options.config ?? { promptPrediction: true, predictionCandidates: 3 }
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
    setConfig(next: { promptPrediction: boolean; predictionCandidates: number }) { config = next },
  }
}

async function showCandidates(h: ReturnType<typeof makeHarness>, fake: ReturnType<typeof makeFakeActions>, sessionId = 's1') {
  h.controller.observe(facts({ sessionId, running: true }), fake.actions)
  h.controller.observe(facts({ sessionId, running: false }), fake.actions)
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

describe('liangshen client prediction controller', () => {
  it('user only requests after a running-to-settled transition with empty plain draft and deduplicates per turn', async () => {
    // Given: an idle session observed for the first time and a fake fetch transport
    const h = makeHarness()
    const { actions } = makeFakeActions()
    // When: initial idle observation, running frames and then one settle with repeated idle notifications occur
    h.controller.observe(facts({ running: false }), actions)
    h.controller.observe(facts({ running: true }), actions)
    h.controller.observe(facts({ running: true }), actions)
    const beforeSettle = h.fetchCalls.length
    h.controller.observe(facts({ running: false }), actions)
    await flushMicrotasks()
    h.controller.observe(facts({ running: false }), actions)
    h.controller.observe(facts({ running: false }), actions)
    // Then: exactly one POST fired on settle and repeated idle frames do not re-request
    expect(beforeSettle).toBe(0)
    expect(h.fetchCalls).toHaveLength(1)
    const call = h.fetchCalls[0]
    expect(call?.url).toBe(PREDICTION_CLIENT_ROUTE)
    expect(call?.init.method).toBe('POST')
    expect(call?.init.credentials).toBe('same-origin')
    expect(call?.body).toEqual({ sessionId: 's1', draftRev: 5, limit: 3 })
    expect(h.controller.getSnapshot()).toMatchObject({
      visible: true,
      sessionId: 's1',
      candidates: ['补充单元测试', '运行测试验证', '总结本次改动'],
      activeIndex: 0,
      draftRev: 5,
    })
  })

  it('user never requests for running, non-empty draft, busy phase, blank, removed or read-only subagent states', async () => {
    // Given: twelve state combinations evaluated from an already-running session
    const variants: Partial<PredictionInputFacts>[] = [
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
      { subagentMode: 'continuable', canPrompt: true },
    ]
    const counts: number[] = []
    // When: each variant transitions from running to settled
    for (const variant of variants) {
      const h = makeHarness()
      const { actions } = makeFakeActions()
      h.controller.observe(facts({ running: true, ...variant }), actions)
      h.controller.observe(facts({ running: false, ...variant }), actions)
      await flushMicrotasks()
      counts.push(h.fetchCalls.length)
      h.controller.dispose()
    }
    // Then: every ineligible state made zero requests while only the continuable writable subagent requested
    expect(counts).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])
  })

  it('user never requests or displays predictions outside the LiangShen preset', async () => {
    // Given: an enabled controller whose current session resolves to another preset
    const h = makeHarness({ extraOptions: { isLiangShenSession: () => false } })
    const fake = makeFakeActions()
    // When: a running turn settles with an empty draft
    h.controller.observe(facts({ running: true }), fake.actions)
    h.controller.observe(facts({ running: false }), fake.actions)
    await flushMicrotasks()
    // Then: no request, visible candidate, adoption, or draft write occurs
    expect(h.fetchCalls).toHaveLength(0)
    expect(h.controller.getSnapshot().visible).toBe(false)
    expect(h.controller.adopt()).toBe(false)
    expect(fake.state.draft).toBe('')
  })

  it('user honors promptPrediction off and discards an in-flight response when disabled mid-flight', async () => {
    // Given: prediction disabled in live settings and then enabled for one request
    const h = makeHarness({ config: { promptPrediction: false, predictionCandidates: 3 } })
    const { actions } = makeFakeActions()
    h.controller.observe(facts({ running: true }), actions)
    h.controller.observe(facts({ running: false }), actions)
    await flushMicrotasks()
    const disabledCalls = h.fetchCalls.length

    const pendingResponse = Promise.withResolvers<Response>()
    h.respond(() => pendingResponse.promise)
    h.setConfig({ promptPrediction: true, predictionCandidates: 3 })
    h.controller.observe(facts({ running: true }), actions)
    h.controller.observe(facts({ running: false }), actions)
    const inflightCalls = h.fetchCalls.length
    h.setConfig({ promptPrediction: false, predictionCandidates: 3 })
    h.controller.observe(facts({ running: false }), actions)
    const abortedOnDisable = h.fetchCalls[0]?.signal?.aborted
    pendingResponse.resolve(okResponse(['不应显示的旧候选']))
    await flushMicrotasks()

    const hRace = makeHarness({ config: { promptPrediction: true, predictionCandidates: 3 } })
    const pendingRace = Promise.withResolvers<Response>()
    hRace.respond(() => pendingRace.promise)
    hRace.controller.observe(facts({ running: true }), actions)
    hRace.controller.observe(facts({ running: false }), actions)
    hRace.setConfig({ promptPrediction: false, predictionCandidates: 3 })
    pendingRace.resolve(okResponse(['被动丢弃的迟到候选']))
    await flushMicrotasks()
    // When: the response arrives after the config toggle disabled prediction
    // Then: nothing becomes visible and active disable aborts the in-flight signal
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
    const a1 = makeFakeActions().actions
    const a2 = makeFakeActions().actions
    // When: both settle and receive responses
    hThree.controller.observe(facts({ running: true }), a1)
    hThree.controller.observe(facts({ running: false }), a1)
    hTwo.controller.observe(facts({ running: true }), a2)
    hTwo.controller.observe(facts({ running: false }), a2)
    await flushMicrotasks()
    // Then: lists are capped to 3 and 2 and request body carries configured limit
    expect(hThree.controller.getSnapshot().candidates).toEqual(six.slice(0, 3))
    expect(hTwo.controller.getSnapshot().candidates).toEqual(six.slice(0, 2))
    expect(hTwo.fetchCalls[0]?.body.limit).toBe(2)
  })

  it('user adopts a candidate via insertText CAS without setDraft, submit or attachment chip loss', async () => {
    // Given: predictions visible above an empty draft that still owns an attachment chip
    const h = makeHarness()
    const fake = makeFakeActions({ attachmentIds: ['file-chip-1'], chipTokens: ['chip-token'] })
    await showCandidates(h, fake)
    expect(h.controller.getSnapshot().visible).toBe(true)
    // When: the user clicks the second candidate, clicks again and later clears draft back to empty
    const firstAdopt = h.controller.adopt(1)
    const secondAdopt = h.controller.adopt(1)
    h.controller.observe(facts({ running: false, draft: '', draftRev: fake.state.draftRev }), fake.actions)
    // Then: exactly one insertText ran, no setDraft/submit ran, chips survived and UI stayed collapsed
    expect(firstAdopt).toBe(true)
    expect(secondAdopt).toBe(false)
    expect(fake.insertCalls).toEqual([{
      text: '运行测试验证',
      span: { start: 0, end: 0, draftRev: 5 },
    }])
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
    expect(fake.state.draft).toBe('运行测试验证')
    expect(fake.state.attachmentIds).toEqual(['file-chip-1'])
    expect(fake.state.chipTokens).toEqual(['chip-token'])
    expect(h.controller.getSnapshot().visible).toBe(false)
  })

  it('user discards adoption when user typed before clicking, including before React re-observes', async () => {
    // Given: visible predictions for draftRev 5 and two editor states where user typed first
    const hObserved = makeHarness()
    const fObserved = makeFakeActions()
    await showCandidates(hObserved, fObserved)
    fObserved.state.draft = '我已经在输入'
    fObserved.state.draftRev = 6
    hObserved.controller.observe(facts({ draft: '我已经在输入', draftRev: 6 }), fObserved.actions)
    const afterObservedAdopt = hObserved.controller.adopt()

    const hRace = makeHarness()
    const fRace = makeFakeActions()
    await showCandidates(hRace, fRace)
    fRace.state.draft = '抢先输入'
    fRace.state.draftRev = 6
    // When: user clicks before the next observe effect runs
    const raceAdopt = hRace.controller.adopt()
    // Then: neither path overwrites the user draft or uses setDraft/submit
    expect(afterObservedAdopt).toBe(false)
    expect(raceAdopt).toBe(false)
    expect(fObserved.state.draft).toBe('我已经在输入')
    expect(fRace.state.draft).toBe('抢先输入')
    expect(fRace.insertCalls).toHaveLength(0)
    expect(fRace.setDraftCalls).toEqual([])
    expect(fRace.submitCalls).toEqual([])
    expect(hRace.controller.getSnapshot().visible).toBe(false)
  })

  it('user discards adoption when submission phase locks the editor or insertText CAS refuses', async () => {
    // Given: visible predictions whose editor phase silently moved to submitting without a React re-render yet
    const h = makeHarness()
    const fake = makeFakeActions()
    await showCandidates(h, fake)
    fake.state.phase = 'submitting'
    fake.state.insertForceFalse = true
    // When: adoption is attempted against the live locked editor
    const adopted = h.controller.adopt(0)
    // Then: insertText refusal is honored, draft untouched, prediction hidden and nothing submitted
    expect(adopted).toBe(false)
    expect(fake.insertCalls).toHaveLength(1)
    expect(fake.state.draft).toBe('')
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
    expect(h.controller.getSnapshot().visible).toBe(false)
  })

  it('user discards a stale response when draftRev changed in place before re-observe', async () => {
    // Given: an in-flight manual response and a user who typed and deleted back to empty (draftRev advanced)
    const h = makeHarness()
    const fake = makeFakeActions()
    const deferred = Promise.withResolvers<Response>()
    h.respond(() => deferred.promise)
    h.controller.observe(facts({ running: true }), fake.actions)
    h.controller.observe(facts({ running: false }), fake.actions)
    fake.state.draftRev = 7
    fake.state.draft = ''
    // When: the old response arrives before React re-observed the new draftRev
    deferred.resolve(okResponse(['过期候选指令']))
    await flushMicrotasks()
    // Then: CAS revision comparison drops it and keeps the dock hidden
    expect(h.controller.getSnapshot().visible).toBe(false)
    expect(h.controller.getSnapshot().candidates).toEqual([])
    expect(fake.setDraftCalls).toEqual([])
  })

  it('user aborts and discards in-flight predictions when running resumes, draft grows or session detaches', async () => {
    // Given: three separate in-flight requests for three sessions
    const h = makeHarness()
    const pending = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
    let callIndex = 0
    h.respond(() => pending[callIndex++]!.promise)
    const a1 = makeFakeActions().actions
    const a2 = makeFakeActions().actions
    const a3 = makeFakeActions().actions
    h.controller.observe(facts({ sessionId: 'A', running: true }), a1)
    h.controller.observe(facts({ sessionId: 'A', running: false }), a1)
    h.controller.observe(facts({ sessionId: 'B', running: true }), a2)
    h.controller.observe(facts({ sessionId: 'B', running: false }), a2)
    h.controller.observe(facts({ sessionId: 'C', running: true }), a3)
    h.controller.observe(facts({ sessionId: 'C', running: false }), a3)
    expect(h.fetchCalls).toHaveLength(3)
    // When: A starts running again, B draft becomes non-empty, C detaches; then all three resolve late
    h.controller.observe(facts({ sessionId: 'A', running: true }), a1)
    h.controller.observe(facts({ sessionId: 'B', draft: '用户输入了', draftRev: 6 }), a2)
    h.controller.detach('C')
    pending[0]!.resolve(okResponse(['A 的旧响应']))
    pending[1]!.resolve(okResponse(['B 的旧响应']))
    pending[2]!.resolve(okResponse(['C 的旧响应']))
    await flushMicrotasks()
    // Then: all three fetch signals aborted and nothing is displayed
    expect(h.fetchCalls.every(call => call.signal?.aborted === true)).toBe(true)
    expect(h.controller.getSnapshot().visible).toBe(false)
    expect(h.controller.getSnapshot().candidates).toEqual([])
  })

  it('user suppresses superseded responses so an older slow request cannot overwrite a newer turn', async () => {
    // Given: turn 1 request hangs while a second turn completes and resolves first
    const h = makeHarness()
    const slow = Promise.withResolvers<Response>()
    const fast = Promise.withResolvers<Response>()
    let calls = 0
    h.respond(() => (calls++ === 0 ? slow.promise : fast.promise))
    const fake = makeFakeActions()
    h.controller.observe(facts({ running: true }), fake.actions)
    h.controller.observe(facts({ running: false }), fake.actions)
    h.controller.observe(facts({ running: true }), fake.actions)
    h.controller.observe(facts({ running: false }), fake.actions)
    fast.resolve(okResponse(['新一轮的建议']))
    await flushMicrotasks()
    expect(h.controller.getSnapshot().candidates).toEqual(['新一轮的建议'])
    // When: the stale turn-1 response finally resolves
    slow.resolve(okResponse(['上一轮的迟到建议']))
    await flushMicrotasks()
    // Then: the newer candidates remain untouched
    expect(h.fetchCalls[0]?.signal?.aborted).toBe(true)
    expect(h.controller.getSnapshot().candidates).toEqual(['新一轮的建议'])
  })

  it('user collapses on Escape and switches with Alt+Arrow keys without swallowing plain Enter', async () => {
    // Given: three visible candidates at index 0
    const h = makeHarness()
    const fake = makeFakeActions()
    await showCandidates(h, fake)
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
    // Then: indices moved 0->1->2->0->2, plain Enter was not consumed, Esc consumed once and second Esc passes through
    expect([r1, r2, r3, indexAfterWrap, r4, indexAfterUp]).toEqual([true, true, true, 0, true, 2])
    expect(down1.record).toEqual({ prevented: 1, stopped: 1 })
    expect(plainEnter).toBe(false)
    expect(enter.record).toEqual({ prevented: 0, stopped: 0 })
    expect(escHandled).toBe(true)
    expect(esc.record).toEqual({ prevented: 1, stopped: 1 })
    expect(secondEscHandled).toBe(false)
    expect(secondEsc.record).toEqual({ prevented: 0, stopped: 0 })
    expect(h.controller.getSnapshot().visible).toBe(false)
    expect(fake.setDraftCalls).toEqual([])
  })

  it('user fills highlighted candidate on Alt+Enter into draft without submitting or hijacking plain Enter', async () => {
    // Given: three visible candidates and active index switched to 1
    const h = makeHarness()
    const fake = makeFakeActions()
    await showCandidates(h, fake)
    h.controller.handleKey(keyEvent('ArrowDown', { altKey: true }).event)
    const altEnter = keyEvent('Enter', { altKey: true })
    // When: user presses Alt+Enter
    const handled = h.controller.handleKey(altEnter.event)
    // Then: candidate 1 is inserted via CAS, Enter was consumed so composer never submits it, snapshot collapses
    expect(handled).toBe(true)
    expect(altEnter.record).toEqual({ prevented: 1, stopped: 1 })
    expect(fake.state.draft).toBe('运行测试验证')
    expect(fake.insertCalls).toHaveLength(1)
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
    expect(h.controller.getSnapshot().visible).toBe(false)
  })

  it('user yields keyboard priority to IME composition, open slash or mention menus and modals', async () => {
    // Given: visible predictions
    const h = makeHarness()
    const fake = makeFakeActions()
    await showCandidates(h, fake)
    const imeEsc = keyEvent('Escape', { isComposing: true })
    const ime229 = keyEvent('Escape', { keyCode: 229 })
    const menuEsc = keyEvent('Escape')
    const menuAlt = keyEvent('ArrowDown', { altKey: true })
    const modalEsc = keyEvent('Escape')
    // When: IME composition or open menu/modal guards are active
    const results = [
      h.controller.handleKey(imeEsc.event, {}),
      h.controller.handleKey(ime229.event, {}),
      h.controller.handleKey(menuEsc.event, { menuOpen: true }),
      h.controller.handleKey(menuAlt.event, { menuOpen: true }),
      h.controller.handleKey(modalEsc.event, { modalOpen: true }),
    ]
    // Then: every key passes through untouched and predictions stay open
    expect(results).toEqual([false, false, false, false, false])
    for (const rec of [imeEsc, ime229, menuEsc, menuAlt, modalEsc]) {
      expect(rec.record).toEqual({ prevented: 0, stopped: 0 })
    }
    expect(h.controller.getSnapshot().visible).toBe(true)
    expect(h.controller.getSnapshot().activeIndex).toBe(0)
  })

  it('user silently degrades HTTP errors, non-ok payloads and network failures and recovers on a later turn', async () => {
    // Given: three failing responses followed by a normal response
    const h = makeHarness()
    const modes: ('http500' | 'badOk' | 'throw')[] = ['http500', 'badOk', 'throw']
    h.respond(() => {
      const mode = modes[h.fetchCalls.length - 1]
      if (mode === 'http500') return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) } as unknown as Response)
      if (mode === 'badOk') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: false, error: 'internal_error' }) } as unknown as Response)
      return Promise.reject(new TypeError('network offline'))
    })
    const fake = makeFakeActions()
    // When: three turns fail and a fourth turn succeeds
    for (let turn = 0; turn < 3; turn += 1) {
      h.controller.observe(facts({ running: true }), fake.actions)
      h.controller.observe(facts({ running: false }), fake.actions)
      await flushMicrotasks()
    }
    const afterFailuresVisible = h.controller.getSnapshot().visible
    h.respond(() => Promise.resolve(okResponse(['恢复后的下一步指令'])))
    h.controller.observe(facts({ running: true }), fake.actions)
    h.controller.observe(facts({ running: false }), fake.actions)
    await flushMicrotasks()
    // Then: failures never throw or show UI and a later turn recovers cleanly
    expect(afterFailuresVisible).toBe(false)
    expect(h.fetchCalls).toHaveLength(4)
    expect(h.controller.getSnapshot().candidates).toEqual(['恢复后的下一步指令'])
    expect(h.controller.getSnapshot().visible).toBe(true)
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
      h.controller.observe(facts({ running: true }), fake.actions)
      h.controller.observe(facts({ running: false }), fake.actions)
      // When: the timeout deadline elapses without a response
      await vi.advanceTimersByTimeAsync(1_000)
      await flushMicrotasks()
      // Then: the request signal aborted and no candidates became visible
      expect(h.fetchCalls[0]?.signal?.aborted).toBe(true)
      expect(h.controller.getSnapshot().visible).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('operator installs client slots on conversation.input.dock and cleans up listeners and inflight work on dispose', async () => {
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
    controller.observe(facts({ running: true }), fake.actions)
    controller.observe(facts({ running: false }), fake.actions)
    await flushMicrotasks()
    // When: the component registration face is inspected and plugin teardown runs
    const injectFn = registered[0]?.options.inject as (() => { prediction: { getSnapshot(): { visible: boolean } } }) | undefined
    const faceSnapshot = injectFn?.().prediction.getSnapshot()
    for (const teardown of teardowns) teardown()
    // Then: slot id and scope key match the official dock and teardown removes every resource
    expect(injectKeys).toEqual(['conversation.input.dock'])
    expect(registered).toHaveLength(1)
    expect(registered[0]?.options.name).toBe('conversation.input.dock')
    expect(registered[0]?.options.id).toBe(PREDICTION_SLOT_ID)
    expect(faceSnapshot?.visible).toBe(true)
    expect(capturedKeyListener).toBeInstanceOf(Function)
    expect(removedKeyListeners).toBe(1)
    expect(unregisterCalls).toBe(1)
    expect(slotWaitDisposers).toBe(1)
    expect(controller.getSnapshot().visible).toBe(false)
    expect(controller.getSnapshot().candidates).toEqual([])
  })

  it('user refreshes live candidates and cancels work immediately when config subscription fires', async () => {
    // Given: installed client with two visible candidates and a subscribeConfig hook
    let config = { promptPrediction: true, predictionCandidates: 3 }
    let configListener: (() => void) | undefined
    let unsubscribed = 0
    const teardowns: (() => void)[] = []
    const ctx = {
      get() { return undefined },
      effect(fn: () => () => void) { teardowns.push(fn()); return () => {} },
    } as unknown as Context
    const controller = installPredictionClient(ctx, () => config, {
      fetchImpl: (() => Promise.resolve(okResponse(['候选一指令', '候选二指令', '候选三指令']))) as unknown as typeof fetch,
      addKeyListener: () => () => {},
      isLiangShenSession: () => true,
      subscribeConfig(listener: () => void) {
        configListener = listener
        return () => { unsubscribed += 1 }
      },
    })
    const fake = makeFakeActions()
    controller.observe(facts({ running: true }), fake.actions)
    controller.observe(facts({ running: false }), fake.actions)
    await flushMicrotasks()
    expect(controller.getSnapshot().candidates).toHaveLength(3)
    // When: user lowers predictionCandidates to 1 and then disables promptPrediction
    config = { promptPrediction: true, predictionCandidates: 1 }
    configListener?.()
    const afterShrink = controller.getSnapshot().candidates
    config = { promptPrediction: false, predictionCandidates: 1 }
    configListener?.()
    for (const teardown of teardowns) teardown()
    // Then: visible candidates shrink live, disable hides them and teardown releases subscription
    expect(afterShrink).toEqual(['候选一指令'])
    expect(unsubscribed).toBe(1)
    expect(controller.getSnapshot().visible).toBe(false)
  })
})
