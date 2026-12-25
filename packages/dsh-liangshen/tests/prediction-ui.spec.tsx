// @vitest-environment jsdom

import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  PredictionClientController,
  defaultAddKeyListener,
  type PredictionInputActionsLike,
} from '../src/client/prediction.ts'
import { PredictionDock, type PredictionDockProps } from '../src/client/predictionOverlay.tsx'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => { root.unmount() })
  }
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
})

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

function makeFakeActions() {
  const state = { draft: '', draftRev: 5, phase: 'plain', attachmentIds: ['chip-attachment-1'] }
  const insertCalls: string[] = []
  const setDraftCalls: string[] = []
  const submitCalls: number[] = []
  const actions: PredictionInputActionsLike = {
    captureInsertion() {
      return { start: 0, end: 0, draftRev: state.draftRev }
    },
    insertText(text, span) {
      insertCalls.push(text)
      if (span.draftRev !== state.draftRev || state.phase !== 'plain') return false
      state.draft = text
      state.draftRev += 1
      return true
    },
  }
  return {
    state,
    insertCalls,
    setDraftCalls,
    submitCalls,
    actions: Object.assign(actions, {
      setDraft(text: string) { setDraftCalls.push(text); state.draft = text; state.draftRev += 1 },
      submit() { submitCalls.push(state.draftRev) },
    }),
  }
}

interface SessionOverrides {
  running?: boolean
  removed?: boolean
  blank?: boolean
  awaitingFirstTurn?: boolean
  subagentMode?: 'one-shot' | 'continuable' | 'unknown'
}

interface InputOverrides {
  draft?: string
  draftRev?: number
  phase?: string
}

function makeProps(
  controller: PredictionClientController,
  actions: PredictionInputActionsLike,
  sessionOverrides: SessionOverrides = {},
  inputOverrides: InputOverrides = {},
  canPrompt = true,
): PredictionDockProps {
  const subagentMode = sessionOverrides.subagentMode
  const session = {
    sessionId: 's1',
    running: sessionOverrides.running ?? false,
    removed: sessionOverrides.removed ?? false,
    blank: sessionOverrides.blank ?? false,
    awaitingFirstTurn: sessionOverrides.awaitingFirstTurn ?? false,
    subagent: subagentMode === undefined ? null : { address: { mode: subagentMode } },
  } as unknown as SessionSnapshot
  const input = {
    draft: inputOverrides.draft ?? '',
    draftRev: inputOverrides.draftRev ?? 5,
    phase: inputOverrides.phase ?? 'plain',
    attachmentIds: [],
  } as unknown as InputState
  return {
    prediction: controller.face(),
    sessionId: 's1',
    inputActions: actions,
    useInput: ((sel: (value: InputState) => unknown) => sel(input)) as PredictionDockProps['useInput'],
    useSession: ((sel: (value: SessionSnapshot) => unknown) => sel(session)) as PredictionDockProps['useSession'],
    useAccess: (action: string) => (action === 'session/prompt' ? canPrompt : true),
  } as unknown as PredictionDockProps
}

async function makeReadyController(candidates = ['补充单元测试', '运行测试验证', '总结本次改动']) {
  const fetchImpl = (() => Promise.resolve(okResponse(candidates))) as unknown as typeof fetch
  const controller = new PredictionClientController(
    { locale: { getLocale: () => ({ active: 'zh' }) } } as unknown as Context,
    () => ({ promptPrediction: true, predictionCandidates: 3 }),
    { fetchImpl, addKeyListener: () => () => {}, isLiangShenSession: () => true },
  )
  cleanups.push(() => { controller.dispose() })
  const fake = makeFakeActions()
  return { controller, fake }
}

async function primeVisible(controller: PredictionClientController, actions: PredictionInputActionsLike) {
  controller.observe({
    sessionId: 's1', running: true, blank: false, removed: false, awaitingFirstTurn: false,
    subagentMode: null, canPrompt: true, draft: '', draftRev: 5, phase: 'plain',
  }, actions)
  controller.observe({
    sessionId: 's1', running: false, blank: false, removed: false, awaitingFirstTurn: false,
    subagentMode: null, canPrompt: true, draft: '', draftRev: 5, phase: 'plain',
  }, actions)
  await flushMicrotasks()
}

function mount(props: PredictionDockProps): HTMLElement {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => { root.render(<PredictionDock {...props} />) })
  return container
}

describe('liangshen prediction dock component', () => {
  it('user sees three candidate buttons and clicking one writes draft via insertText without submit or chip loss', async () => {
    // Given: a controller with three visible predictions and a fake editor holding an attachment chip
    const { controller, fake } = await makeReadyController()
    await primeVisible(controller, fake.actions)
    // When: the dock mounts and the user clicks the second candidate button
    const container = mount(makeProps(controller, fake.actions))
    const dockBefore = container.querySelectorAll('[data-testid="liangshen-prediction-dock"]')
    const buttons = container.querySelectorAll('button[data-dsh-part="prediction-item"]')
    act(() => {
      buttons[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // Then: three items rendered initially, click inserted text only and closed the dock
    expect(dockBefore).toHaveLength(1)
    expect(dockBefore[0]?.getAttribute('data-dsh-plugin')).toBe('liangshen')
    expect(buttons).toHaveLength(3)
    expect(buttons[1]?.textContent).toContain('运行测试验证')
    expect(fake.insertCalls).toEqual(['运行测试验证'])
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
    expect(fake.state.attachmentIds).toEqual(['chip-attachment-1'])
    expect(container.querySelectorAll('[data-testid="liangshen-prediction-dock"]')).toHaveLength(0)
  })

  it('user renders nothing when running, draft non-empty, submitting or subagent read-only despite stale store', async () => {
    // Given: pre-populated visible stores and render-time props in ineligible states
    const cases: Array<{ session: SessionOverrides; input: InputOverrides; canPrompt: boolean }> = [
      { session: { running: true }, input: {}, canPrompt: true },
      { session: {}, input: { draft: '用户已经输入了内容' }, canPrompt: true },
      { session: {}, input: { phase: 'submitting' }, canPrompt: true },
      { session: { subagentMode: 'one-shot' }, input: {}, canPrompt: true },
      { session: { subagentMode: 'unknown' }, input: {}, canPrompt: true },
      { session: {}, input: {}, canPrompt: false },
    ]
    const counts: number[] = []
    // When: each ineligible occurrence renders with a pre-filled store before effects can even settle
    for (const entry of cases) {
      const { controller, fake } = await makeReadyController()
      await primeVisible(controller, fake.actions)
      const container = mount(makeProps(controller, fake.actions, entry.session, entry.input, entry.canPrompt))
      counts.push(container.querySelectorAll('[data-testid="liangshen-prediction-dock"]').length)
      controller.dispose()
    }
    // Then: none of the ineligible renders shows a prediction dock
    expect(counts).toEqual([0, 0, 0, 0, 0, 0])
  })

  it('user presses Escape in real DOM without reaching the official bubble Esc-Esc stop listener', async () => {
    // Given: a real window capture listener from our module plus a simulated official bubble stop-shortcut listener
    const { controller, fake } = await makeReadyController()
    await primeVisible(controller, fake.actions)
    const officialEscapes: string[] = []
    const removeCapture = defaultAddKeyListener(event => { controller.handleKey(event) })
    cleanups.push(removeCapture)
    const officialBubble = (event: KeyboardEvent): void => {
      if (event.code === 'Escape' && !event.defaultPrevented) officialEscapes.push(event.code)
    }
    window.addEventListener('keydown', officialBubble)
    cleanups.push(() => { window.removeEventListener('keydown', officialBubble) })

    const container = mount(makeProps(controller, fake.actions))
    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    container.append(editor)
    // When: Escape is pressed twice through real DOM event propagation from the editor
    const first = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })
    act(() => { editor.dispatchEvent(first) })
    const afterFirstVisible = container.querySelectorAll('[data-testid="liangshen-prediction-dock"]').length
    const escapesAfterFirst = officialEscapes.length
    const second = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })
    act(() => { editor.dispatchEvent(second) })
    // Then: first Escape collapsed dock without reaching bubble listener; second Escape behaves normally
    expect(afterFirstVisible).toBe(0)
    expect(first.defaultPrevented).toBe(true)
    expect(escapesAfterFirst).toBe(0)
    expect(second.defaultPrevented).toBe(false)
    expect(officialEscapes).toHaveLength(1)
  })

  it('user switches active candidate with real Alt+ArrowDown events and ignores IME process keys', async () => {
    // Given: visible dock rendered with three candidates
    const { controller, fake } = await makeReadyController()
    await primeVisible(controller, fake.actions)
    const removeCapture = defaultAddKeyListener(event => { controller.handleKey(event) })
    cleanups.push(removeCapture)
    const container = mount(makeProps(controller, fake.actions))
    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    container.append(editor)
    // When: Alt+ArrowDown and then an IME Process key are dispatched
    const altDown = new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', altKey: true, bubbles: true, cancelable: true })
    act(() => { editor.dispatchEvent(altDown) })
    const activeAfterAlt = container.querySelector('[data-active="true"]')?.getAttribute('data-index')
    const processKey = new KeyboardEvent('keydown', { key: 'Process', code: 'Process', bubbles: true, cancelable: true })
    act(() => { editor.dispatchEvent(processKey) })
    const activeAfterIme = container.querySelector('[data-active="true"]')?.getAttribute('data-index')
    // Then: Alt+ArrowDown switched highlight without editing draft; IME key neither switched nor got swallowed
    expect(altDown.defaultPrevented).toBe(true)
    expect(activeAfterAlt).toBe('1')
    expect(processKey.defaultPrevented).toBe(false)
    expect(activeAfterIme).toBe('1')
    expect(fake.insertCalls).toEqual([])
    expect(fake.setDraftCalls).toEqual([])
  })
})
