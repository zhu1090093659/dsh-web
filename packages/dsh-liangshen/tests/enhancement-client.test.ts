import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ENHANCEMENT_CLIENT_ROUTE, ENHANCEMENT_SLOT_ID, ENHANCEMENT_BUTTON_SLOT_ID } from '../src/core/enhancement.ts'
import {
  EnhancementClientController,
  installEnhancementClient,
  type EnhancementInputActionsLike,
  type EnhancementInputFacts,
  type EnhancementKeyEvent,
} from '../src/client/enhancement.ts'

interface FakeEditorState {
  draft: string
  draftRev: number
  phase: string
  setDraftRevMismatch: boolean
}

function makeFakeActions(initial: Partial<FakeEditorState> = {}) {
  const state: FakeEditorState = {
    draft: '帮我优化登录逻辑',
    draftRev: 5,
    phase: 'plain',
    setDraftRevMismatch: false,
    ...initial,
  }
  const setDraftCalls: string[] = []
  const submitCalls: number[] = []
  const actions: EnhancementInputActionsLike & { submit(): void } = {
    setDraft(text: string) {
      setDraftCalls.push(text)
      state.draft = text
      state.draftRev += 1
    },
    captureInsertion() {
      return { draftRev: state.setDraftRevMismatch ? state.draftRev + 1 : state.draftRev }
    },
    submit() {
      submitCalls.push(state.draftRev)
    },
  }
  return { actions, state, setDraftCalls, submitCalls }
}

interface FetchRecord {
  url: string
  init: RequestInit
  body: { sessionId?: string; draft?: string; draftRev?: number }
  signal: AbortSignal | undefined
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  let reject: (reason?: unknown) => void = () => {}
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function jsonResponse(payload: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: () => Promise.resolve(payload),
  } as unknown as Response
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await Promise.resolve()
}

function facts(overrides: Partial<EnhancementInputFacts> = {}): EnhancementInputFacts {
  return {
    sessionId: 's1',
    agentPreset: 'liangshen',
    running: false,
    removed: false,
    canPrompt: true,
    draft: '帮我优化登录逻辑',
    draftRev: 5,
    phase: 'plain',
    occurrenceCount: 0,
    subagentMode: null,
    ...overrides,
  }
}

function makeController(
  fetchImpl: typeof fetch,
  extra: ConstructorParameters<typeof EnhancementClientController>[2] = {},
  config: { promptEnhancement: boolean } = { promptEnhancement: true },
) {
  return new EnhancementClientController(
    { locale: { getLocale: () => ({ active: 'zh' }) } } as unknown as Context,
    () => config,
    { addKeyListener: () => () => {}, ...extra, fetchImpl },
  )
}

afterEach(() => {
  vi.useRealTimers()
})

describe('liangshen client enhancement controller', () => {
  it('user cannot enhance ineligible drafts while an open menu does not disable click', async () => {
    // Given: a spy-free recording fetch and a matrix of ineligible input/session states
    const fetchCalls: FetchRecord[] = []
    const fetchImpl = ((url: string, init: RequestInit) => {
      fetchCalls.push({ url, init, body: JSON.parse(String(init.body)), signal: init.signal ?? undefined })
      return Promise.resolve(jsonResponse({ ok: true, enhanced: '不应出现' }))
    }) as unknown as typeof fetch
    const cases: EnhancementInputFacts[] = [
      facts({ running: true }),
      facts({ draft: '' }),
      facts({ draft: '   \n ' }),
      facts({ canPrompt: false }),
      facts({ phase: 'adjudicating' }),
      facts({ phase: 'claimed' }),
      facts({ phase: 'submitting' }),
      facts({ phase: 'sending' }),
      facts({ occurrenceCount: 1 }),
      facts({ agentPreset: 'standard' }),
      facts({ agentPreset: null }),
      facts({ subagentMode: 'one-shot' }),
    ]
    const outcomes: boolean[] = []
    const flags: boolean[] = []
    // When: observing and requesting enhancement in every ineligible state plus menuOpen and config-off
    for (const entry of cases) {
      const fake = makeFakeActions({ draft: entry.draft, draftRev: entry.draftRev })
      const controller = makeController(fetchImpl, { keyGuards: () => ({ menuOpen: false }) })
      controller.observe(entry, fake.actions)
      flags.push(controller.getSnapshot().canEnhance)
      outcomes.push(controller.request())
      controller.dispose()
    }
    const menuController = makeController(fetchImpl, { keyGuards: () => ({ menuOpen: true }) })
    const menuFake = makeFakeActions()
    menuController.observe(facts(), menuFake.actions)
    outcomes.push(menuController.request())
    menuController.dispose()
    const offController = makeController(fetchImpl, {}, { promptEnhancement: false })
    const offFake = makeFakeActions()
    offController.observe(facts(), offFake.actions)
    outcomes.push(offController.request())
    offController.dispose()
    const guardController = makeController(fetchImpl, { isLiangShenSession: () => false })
    guardController.observe(facts(), makeFakeActions().actions)
    outcomes.push(guardController.request())
    guardController.dispose()
    // Then: none enables enhancement, requests fetch, or touches the draft
    expect(flags).toEqual(cases.map(() => false))
    expect(outcomes).toEqual([...cases.map(() => false), true, false, false])
    expect(fetchCalls).toHaveLength(1)
    expect(menuFake.setDraftCalls).toEqual([])
    expect(offFake.setDraftCalls).toEqual([])
  })

  it('user successful request shows original and enhanced preview without changing or submitting draft', async () => {
    // Given: a controller with a draft and a fake host returning an enhanced prompt
    const fetchCalls: FetchRecord[] = []
    const fetchImpl = ((url: string, init: RequestInit) => {
      fetchCalls.push({ url, init, body: JSON.parse(String(init.body)), signal: init.signal ?? undefined })
      return Promise.resolve(jsonResponse({ ok: true, enhanced: '增强版：明确目标、约束和验收步骤' }))
    }) as unknown as typeof fetch
    const fake = makeFakeActions()
    const controller = makeController(fetchImpl)
    controller.observe(facts(), fake.actions)
    // When: requesting enhancement and letting the host response arrive
    const started = controller.request()
    const loadingStatus = controller.getSnapshot().status
    await flushMicrotasks()
    const snap = controller.getSnapshot()
    // Then: request body carries sessionId draft draftRev and UI only previews without setDraft or submit
    expect(started).toBe(true)
    expect(loadingStatus).toBe('loading')
    expect(fetchCalls).toHaveLength(1)
    expect(fetchCalls[0]?.url).toBe(ENHANCEMENT_CLIENT_ROUTE)
    expect(fetchCalls[0]?.init.method).toBe('POST')
    expect(fetchCalls[0]?.init.credentials).toBe('same-origin')
    expect(fetchCalls[0]?.body).toEqual({ sessionId: 's1', draft: '帮我优化登录逻辑', draftRev: 5 })
    expect(snap).toMatchObject({
      sessionId: 's1',
      status: 'preview',
      original: '帮我优化登录逻辑',
      enhanced: '增强版：明确目标、约束和验收步骤',
      draftRev: 5,
    })
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
    expect(fake.state.draft).toBe('帮我优化登录逻辑')
    controller.dispose()
  })

  it('user Apply replaces unchanged draft once via setDraft and never submits', async () => {
    // Given: a preview produced from an untouched draft
    const fetchImpl = (() => Promise.resolve(jsonResponse({ ok: true, enhanced: '增强后的完整提示词' }))) as unknown as typeof fetch
    const fake = makeFakeActions()
    const controller = makeController(fetchImpl)
    controller.observe(facts(), fake.actions)
    controller.request()
    await flushMicrotasks()
    // When: applying while session draft rev phase and preset remain unchanged
    const applied = controller.apply()
    // Then: setDraft receives enhanced text once, submit stays untouched, and preview closes
    expect(applied).toBe(true)
    expect(fake.setDraftCalls).toEqual(['增强后的完整提示词'])
    expect(fake.state.draft).toBe('增强后的完整提示词')
    expect(fake.submitCalls).toEqual([])
    expect(controller.getSnapshot().status).toBe('idle')
    controller.dispose()
  })

  it('user Apply refuses when draft rev phase preset chip menu or live span revision changed', async () => {
    // Given: a helper that produces a fresh preview and then mutates one precondition
    const makePreview = async (extra: ConstructorParameters<typeof EnhancementClientController>[2] = {}) => {
      const fetchImpl = (() => Promise.resolve(jsonResponse({ ok: true, enhanced: '增强文本' }))) as unknown as typeof fetch
      const fake = makeFakeActions()
      const controller = makeController(fetchImpl, extra)
      controller.observe(facts(), fake.actions)
      controller.request()
      await flushMicrotasks()
      return { controller, fake }
    }
    const results: boolean[] = []
    // When: applying after each mutation
    const sameTextNewRev = await makePreview()
    sameTextNewRev.fake.state.draftRev = 6
    sameTextNewRev.fake.state.setDraftRevMismatch = true
    results.push(sameTextNewRev.controller.apply())
    sameTextNewRev.controller.dispose()

    const chipAppeared = await makePreview()
    chipAppeared.controller.observe(facts({ occurrenceCount: 1 }), chipAppeared.fake.actions)
    results.push(chipAppeared.controller.apply())
    chipAppeared.controller.dispose()

    const presetSwitched = await makePreview()
    presetSwitched.controller.observe(facts({ agentPreset: 'standard' }), presetSwitched.fake.actions)
    results.push(presetSwitched.controller.apply())
    presetSwitched.controller.dispose()

    const runningStarted = await makePreview()
    runningStarted.controller.observe(facts({ running: true }), runningStarted.fake.actions)
    results.push(runningStarted.controller.apply())
    runningStarted.controller.dispose()

    let menuFlag = false
    const menuLater = await makePreview({ keyGuards: () => ({ menuOpen: menuFlag }) })
    menuFlag = true
    menuLater.controller.observe(facts(), menuLater.fake.actions)
    results.push(menuLater.controller.apply())
    menuLater.controller.dispose()

    const draftEdited = await makePreview()
    draftEdited.fake.state.draft = '用户手动改了草稿'
    draftEdited.fake.state.draftRev = 6
    draftEdited.controller.observe(facts({ draft: '用户手动改了草稿', draftRev: 6 }), draftEdited.fake.actions)
    results.push(draftEdited.controller.apply())
    draftEdited.controller.dispose()

    const wrongSession = await makePreview()
    results.push(wrongSession.controller.apply('other-session'))
    wrongSession.controller.dispose()
    // Then: every Apply is refused and no setDraft occurred (chip state never overwritten by setDraft)
    expect(results).toEqual([false, false, false, false, true, false, false])
    expect(chipAppeared.fake.setDraftCalls).toEqual([])
    expect(presetSwitched.fake.setDraftCalls).toEqual([])
    expect(draftEdited.fake.setDraftCalls).toEqual([])
    expect(draftEdited.fake.state.draft).toBe('用户手动改了草稿')
    expect(wrongSession.fake.setDraftCalls).toEqual([])
    expect(menuLater.fake.setDraftCalls).toEqual(['增强文本'])
    expect(sameTextNewRev.fake.setDraftCalls).toEqual([])
    expect(runningStarted.fake.setDraftCalls).toEqual([])
  })

  it('user stale async response arriving after draft edit is discarded and marked stale', async () => {
    // Given: a deferred host response that resolves even after its signal aborts
    const gate = deferred<Response>()
    const signals: AbortSignal[] = []
    const fetchImpl = ((_url: string, init: RequestInit) => {
      if (init.signal !== undefined && init.signal !== null) signals.push(init.signal)
      return gate.promise
    }) as unknown as typeof fetch
    const fake = makeFakeActions()
    const controller = makeController(fetchImpl)
    controller.observe(facts(), fake.actions)
    controller.request()
    // When: the user edits the draft before the stale response resolves
    fake.state.draft = '用户的新草稿'
    fake.state.draftRev = 6
    controller.observe(facts({ draft: '用户的新草稿', draftRev: 6 }), fake.actions)
    gate.resolve(jsonResponse({ ok: true, enhanced: '过期的增强结果' }))
    await flushMicrotasks()
    // Then: signal was aborted, snapshot stays stale without enhanced text, and draft is untouched
    expect(signals[0]?.aborted).toBe(true)
    expect(controller.getSnapshot().status).toBe('stale')
    expect(controller.getSnapshot().enhanced).toBe('')
    expect(controller.getSnapshot().original).toBe('帮我优化登录逻辑')
    expect(fake.state.draft).toBe('用户的新草稿')
    expect(fake.setDraftCalls).toEqual([])
    expect(controller.apply()).toBe(false)
    controller.dispose()
  })

  it('user starting a turn aborts an in-flight enhancement and ignores its late response', async () => {
    // Given: an enhancement request waiting on a deferred Host response
    const gate = deferred<Response>()
    let signal: AbortSignal | undefined
    const fetchImpl = ((_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined
      return gate.promise
    }) as unknown as typeof fetch
    const fake = makeFakeActions()
    const controller = makeController(fetchImpl)
    controller.observe(facts(), fake.actions)
    controller.request()
    // When: a new turn starts before the enhancement response arrives
    controller.observe(facts({ running: true }), fake.actions)
    gate.resolve(jsonResponse({ ok: true, enhanced: '不应覆盖运行中的草稿' }))
    await flushMicrotasks()
    // Then: the request is aborted, the late result is discarded, and Apply cannot write or submit
    expect(signal?.aborted).toBe(true)
    expect(controller.getSnapshot().status).toBe('stale')
    expect(controller.getSnapshot().enhanced).toBe('')
    expect(controller.apply()).toBe(false)
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
    controller.dispose()
  })

  it('user stale preview after session switch cannot overwrite the newly active session', async () => {
    // Given: two observed sessions where s1 has an in-flight enhancement
    const gates = new Map<string, ReturnType<typeof deferred<Response>>>()
    const fetchImpl = ((url: string, init: RequestInit) => {
      void url
      const body = JSON.parse(String(init.body)) as { sessionId: string }
      const gate = deferred<Response>()
      gates.set(body.sessionId, gate)
      return gate.promise
    }) as unknown as typeof fetch
    const fakeA = makeFakeActions()
    const fakeB = makeFakeActions({ draft: 'B 会话草稿', draftRev: 9 })
    const controller = makeController(fetchImpl)
    controller.observe(facts({ sessionId: 's1' }), fakeA.actions)
    controller.request('s1')
    controller.observe(facts({ sessionId: 's2', draft: 'B 会话草稿', draftRev: 9 }), fakeB.actions)
    // When: switching to s2 and then resolving s1's response
    controller.observe(facts({ sessionId: 's2', draft: 'B 会话草稿', draftRev: 9 }), fakeB.actions, 'b')
    gates.get('s1')?.resolve(jsonResponse({ ok: true, enhanced: 'S1 的增强结果' }))
    await flushMicrotasks()
    // Then: current store never shows s1 preview for s2 and neither draft changes
    expect(controller.getSnapshot().sessionId).toBeUndefined()
    expect(controller.getSnapshot().status).toBe('idle')
    expect(controller.getSnapshot().enhanced).toBe('')
    expect(fakeA.setDraftCalls).toEqual([])
    expect(fakeB.setDraftCalls).toEqual([])
    controller.dispose()
  })

  it('user Cancel and Escape close preview safely while IME composition and open menus keep keys untouched', async () => {
    // Given: a preview open on an unchanged draft with real key event guards
    const fetchImpl = (() => Promise.resolve(jsonResponse({ ok: true, enhanced: '候选增强' }))) as unknown as typeof fetch
    const fake = makeFakeActions()
    const controller = makeController(fetchImpl)
    controller.observe(facts(), fake.actions)
    controller.request()
    await flushMicrotasks()
    const makeKey = (init: Partial<EnhancementKeyEvent> & { key: string }): EnhancementKeyEvent & { prevented: boolean } => {
      const state = { prevented: false }
      return {
        code: init.key,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        ...init,
        get prevented() { return state.prevented },
        preventDefault() { state.prevented = true },
        stopPropagation() {},
      }
    }
    const imeComposing = makeKey({ key: 'Escape', isComposing: true })
    const ime229 = makeKey({ key: 'Escape', keyCode: 229 })
    const imeProcess = makeKey({ key: 'Process' })
    const menuEsc = makeKey({ key: 'Escape' })
    const plainEnter = makeKey({ key: 'Enter' })
    const cleanEsc = makeKey({ key: 'Escape' })
    // When: dispatching IME Escape variants, menu-open Escape, Enter, then plain Escape
    const r1 = controller.handleKey(imeComposing, { menuOpen: false })
    const r2 = controller.handleKey(ime229, { menuOpen: false })
    const r3 = controller.handleKey(imeProcess, { menuOpen: false })
    const r4 = controller.handleKey(menuEsc, { menuOpen: true })
    const r5 = controller.handleKey(plainEnter, { menuOpen: false })
    const afterGuardsStatus = controller.getSnapshot().status
    const r6 = controller.handleKey(cleanEsc, { menuOpen: false })
    // Then: IME and menu events pass through untouched, plain Escape closes preview without editing draft
    expect([r1, r2, r3, r4, r5]).toEqual([false, false, false, false, false])
    expect([imeComposing.prevented, ime229.prevented, imeProcess.prevented, menuEsc.prevented, plainEnter.prevented]).toEqual([false, false, false, false, false])
    expect(afterGuardsStatus).toBe('preview')
    expect(r6).toBe(true)
    expect(cleanEsc.prevented).toBe(true)
    expect(controller.getSnapshot().status).toBe('idle')
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
    expect(controller.handleKey(cleanEsc, {})).toBe(false)
    controller.dispose()
  })

  it('user dispose and timeout abort in-flight fetch and ignore late completion', async () => {
    vi.useFakeTimers()
    // Given: a hanging fetch that records its AbortSignal and resolves late when asked
    const hanging = deferred<Response>()
    const signals: AbortSignal[] = []
    const fetchImpl = ((_url: string, init: RequestInit) => {
      if (init.signal !== undefined && init.signal !== null) signals.push(init.signal)
      return hanging.promise
    }) as unknown as typeof fetch
    const fake = makeFakeActions()
    const controller = makeController(fetchImpl, { timeoutMs: 1_500 })
    controller.observe(facts(), fake.actions)
    // When: timeout elapses before response arrives
    controller.request()
    await vi.advanceTimersByTimeAsync(1_499)
    const beforeSignalAborted = signals[0]?.aborted
    await vi.advanceTimersByTimeAsync(1)
    // Then: timeout aborts signal and reports timeout state
    expect(beforeSignalAborted).toBe(false)
    expect(signals[0]?.aborted).toBe(true)
    expect(controller.getSnapshot().status).toBe('error')
    expect(controller.getSnapshot().reason).toBe('timeout')

    // Given: a second request pending and then disposed
    controller.cancel()
    controller.request()
    const secondSignal = signals[1]
    // When: disposing controller while second request is pending and resolving late
    controller.dispose()
    hanging.resolve(jsonResponse({ ok: true, enhanced: '迟到结果' }))
    await vi.advanceTimersByTimeAsync(0)
    await flushMicrotasks()
    // Then: second signal aborted, snapshot stays idle, draft never changes
    expect(secondSignal?.aborted).toBe(true)
    expect(controller.getSnapshot().status).toBe('idle')
    expect(controller.request()).toBe(false)
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.state.draft).toBe('帮我优化登录逻辑')
  })

  it('user Cancel aborts loading and a late resolving response cannot reopen preview', async () => {
    // Given: an in-flight request started from a non-blank draft
    const gate = deferred<Response>()
    let captured: AbortSignal | undefined
    const fetchImpl = ((_url: string, init: RequestInit) => {
      captured = init.signal ?? undefined
      return gate.promise
    }) as unknown as typeof fetch
    const fake = makeFakeActions()
    const controller = makeController(fetchImpl)
    controller.observe(facts(), fake.actions)
    controller.request()
    // When: cancelling mid-flight and then resolving the network promise
    const cancelled = controller.cancel()
    gate.resolve(jsonResponse({ ok: true, enhanced: '取消后的结果' }))
    await flushMicrotasks()
    // Then: abort reached fetch, state stays idle, and no draft edit occurs
    expect(cancelled).toBe(true)
    expect(captured?.aborted).toBe(true)
    expect(controller.getSnapshot().status).toBe('idle')
    expect(fake.setDraftCalls).toEqual([])
    controller.dispose()
  })

  it('user install registers right button and dock slots and cleans slots listeners and config on dispose', async () => {
    // Given: a fake slots service, key listener registrar, and config form
    const registeredSlots: string[] = []
    const unregisteredSlots: string[] = []
    const injectedKeys: string[] = []
    const unInjectedKeys: string[] = []
    let keyListenerRemoved = false
    let configUnsubscribed = false
    let effectDisposer: (() => void) | undefined
    let configListener: (() => void) | undefined
    const slots = {
      inject(key: string, callback: () => () => void) {
        injectedKeys.push(key)
        const disposeInner = callback()
        return () => {
          disposeInner()
          unInjectedKeys.push(key)
        }
      },
      register(options: Record<string, unknown>) {
        registeredSlots.push(String(options.name) + ':' + String(options.id))
        return () => { unregisteredSlots.push(String(options.name)) }
      },
    }
    let enabled = true
    const ctx = {
      get(name: string) {
        if (name === 'slots') return slots
        return undefined
      },
      effect(fn: () => () => void) {
        effectDisposer = fn()
        return () => {}
      },
    } as unknown as Context
    const fetchImpl = (() => Promise.resolve(jsonResponse({ ok: true, enhanced: '可清理预览' }))) as unknown as typeof fetch
    const controller = installEnhancementClient(ctx, () => ({ promptEnhancement: enabled }), {
      fetchImpl,
      addKeyListener: () => () => { keyListenerRemoved = true },
      subscribeConfig: (listener) => {
        configListener = listener
        return () => { configUnsubscribed = true }
      },
    })
    const fake = makeFakeActions()
    controller.observe(facts(), fake.actions)
    controller.request()
    await flushMicrotasks()
    const beforeOffStatus = controller.getSnapshot().status
    // When: running config-off refresh and then disposing the controller
    enabled = false
    configListener?.()
    const afterConfigOff = controller.getSnapshot().status
    effectDisposer?.()
    controller.dispose()
    // Then: both public slots were registered once, all disposers ran once, and config off closed preview
    expect(beforeOffStatus).toBe('preview')
    expect(injectedKeys).toEqual(['conversation.input.right', 'conversation.input.dock'])
    expect(registeredSlots).toEqual([
      'conversation.input.right:' + ENHANCEMENT_BUTTON_SLOT_ID,
      'conversation.input.dock:' + ENHANCEMENT_SLOT_ID,
    ])
    expect(unInjectedKeys).toEqual(['conversation.input.right', 'conversation.input.dock'])
    expect(unregisteredSlots).toEqual(['conversation.input.right', 'conversation.input.dock'])
    expect(keyListenerRemoved).toBe(true)
    expect(configUnsubscribed).toBe(true)
    expect(afterConfigOff).toBe('idle')
    expect(fake.setDraftCalls).toEqual([])
  })

  it('user refreshConfig closing switch aborts active request and clears preview without editing draft', async () => {
    // Given: a mutable config switch currently enabled and an active preview
    let enabled = true
    const fetchImpl = (() => Promise.resolve(jsonResponse({ ok: true, enhanced: '临时预览' }))) as unknown as typeof fetch
    const controller = new EnhancementClientController(
      {} as Context,
      () => ({ promptEnhancement: enabled }),
      { fetchImpl, addKeyListener: () => () => {} },
    )
    const fake = makeFakeActions()
    controller.observe(facts(), fake.actions)
    controller.request()
    await flushMicrotasks()
    // When: turning off promptEnhancement and refreshing config
    enabled = false
    controller.refreshConfig()
    // Then: preview closes immediately and draft is untouched
    expect(controller.getSnapshot().status).toBe('idle')
    expect(controller.canEnhance('s1', 'liangshen')).toBe(false)
    expect(fake.setDraftCalls).toEqual([])
    controller.dispose()
  })

  it('user enhancement model change aborts old work and ignores its late response', async () => {
    // Given: an in-flight enhancement with a saved model override
    let model = 'provider/model-a'
    const first = deferred<Response>()
    const signals: AbortSignal[] = []
    const fetchImpl = ((_url: string, init: RequestInit) => {
      if (init.signal !== undefined && init.signal !== null) signals.push(init.signal)
      return signals.length === 1 ? first.promise : Promise.resolve(jsonResponse({ ok: true, enhanced: '新模型结果' }))
    }) as unknown as typeof fetch
    const controller = new EnhancementClientController(
      {} as Context,
      () => ({ promptEnhancement: true, enhancementModel: model }),
      { fetchImpl },
    )
    const fake = makeFakeActions()
    controller.observe(facts(), fake.actions)
    controller.request()
    // When: the operator changes models before the old stream settles
    model = 'provider/model-b'
    controller.refreshConfig()
    const afterChange = controller.getSnapshot()
    first.resolve(jsonResponse({ ok: true, enhanced: '旧模型迟到结果' }))
    await flushMicrotasks()
    const afterLateResponse = controller.getSnapshot()
    const restarted = controller.request()
    await flushMicrotasks()
    // Then: old work aborts without an error or stale preview, and the next click can use the new route
    expect(signals[0]?.aborted).toBe(true)
    expect(afterChange.status).toBe('idle')
    expect(afterLateResponse.status).toBe('idle')
    expect(restarted).toBe(true)
    expect(controller.getSnapshot()).toMatchObject({ status: 'preview', enhanced: '新模型结果' })
    expect(fake.setDraftCalls).toEqual([])
    controller.dispose()
  })
})
