// @vitest-environment jsdom

import type { InputState, TurnLocation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  PredictionClientController,
  defaultAddKeyListener,
  type PredictionInputActionsLike,
  type PredictionInputFacts,
} from '../src/client/prediction.ts'
import { PredictionTurnTail, type PredictionTurnTailProps } from '../src/client/predictionOverlay.tsx'
import { PREDICTION_RETRY_DELAY_MS } from '../src/core/prediction.ts'
import type { StorageLike } from '../src/client/prediction-storage.ts'
import css from '../src/client/prediction.module.css'
import { zh } from '../src/client/locales.ts'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => { root.unmount() })
  }
  for (const cleanup of cleanups.splice(0)) cleanup()
  try { window.localStorage.clear() } catch {}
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
  for (let i = 0; i < 50; i += 1) await Promise.resolve()
}

function memoryStorage(): StorageLike {
  const data = new Map<string, string>()
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, String(value)) },
    removeItem: key => { data.delete(key) },
  }
}

function makeFakeActions(initialDraftRev = 5) {
  const state = { draft: '', draftRev: initialDraftRev, phase: 'plain', attachmentIds: [] as string[] }
  const insertCalls: string[] = []
  const setDraftCalls: string[] = []
  const submitCalls: string[] = []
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
    setDraft(text: string) {
      setDraftCalls.push(text)
      state.draft = text
      state.draftRev += 1
    },
    submit() {
      submitCalls.push(state.draft)
      state.draft = ''
      state.draftRev += 1
    },
  }
  return { state, insertCalls, setDraftCalls, submitCalls, actions }
}

interface MountOverrides {
  turn?: number
  seq?: number
  turnStatus?: 'open' | 'closed' | 'unknown'
  turnEndReason?: string
  closingNull?: boolean
  closingTextPresent?: boolean
  sessionModel?: string
  running?: boolean
  draft?: string
  draftRev?: number
  phase?: string
  canPrompt?: boolean
  preset?: string | null
}

function splitRoute(value: string): { provider: string; model: string } {
  const slash = value.indexOf('/')
  return slash > 0 ? { provider: value.slice(0, slash), model: value.slice(slash + 1) } : { provider: 'deepseek', model: value }
}

function closingHasText(overrides: MountOverrides): boolean {
  if (overrides.closingNull === true) return false
  return overrides.closingTextPresent ?? true
}

function makeProps(
  controller: PredictionClientController,
  actions: PredictionInputActionsLike,
  overrides: MountOverrides = {},
): PredictionTurnTailProps {
  const preset = overrides.preset === undefined ? 'liangshen' : overrides.preset
  const session = {
    sessionId: 's1',
    running: overrides.running ?? false,
    removed: false,
    blank: false,
    awaitingFirstTurn: false,
    subagent: null,
  } as unknown as SessionSnapshot
  const input = {
    draft: overrides.draft ?? '',
    draftRev: overrides.draftRev ?? 5,
    phase: overrides.phase ?? 'plain',
    attachmentIds: [],
  } as unknown as InputState
  const reasonKind = overrides.turnEndReason === undefined ? 'completed' : overrides.turnEndReason
  const turn = {
    turn: overrides.turn ?? 1,
    status: overrides.turnStatus ?? 'closed',
    ...((overrides.turnStatus ?? 'closed') === 'closed' || overrides.turnEndReason !== undefined
      ? { end: { type: 'turn/end', data: { turn: overrides.turn ?? 1, reason: { kind: reasonKind } } } }
      : {}),
    data: {
      get: (key: string) => {
        if (key !== 'turn-tail') return undefined
        if (overrides.closingNull === true) return { closing: null }
        const text = closingHasText(overrides) ? '助手完整回复正文' : '   '
        return { closing: { blocks: [{ kind: 'text', text }] } }
      },
    },
  } as unknown as TurnLocation
  const sessionRoute = splitRoute(overrides.sessionModel ?? 'deepseek/deepseek-chat')
  return {
    prediction: controller.face(),
    sessionId: 's1',
    turn,
    seq: overrides.seq ?? 10,
    openFile: () => {},
    inputActions: actions,
    useInput: ((sel: (value: InputState) => unknown) => sel(input)) as PredictionTurnTailProps['useInput'],
    useSession: ((sel: (value: SessionSnapshot) => unknown) => sel(session)) as PredictionTurnTailProps['useSession'],
    useProjection: ((key: string) => (
      key === 'agentPreset' ? preset : key === 'modelSelection' ? { lastUsed: null, next: sessionRoute } : undefined
    )) as PredictionTurnTailProps['useProjection'],
    useAccess: ((action: string) => (action === 'session/prompt' ? (overrides.canPrompt ?? true) : true)) as PredictionTurnTailProps['useAccess'],
  } as unknown as PredictionTurnTailProps
}

function factsFor(overrides: MountOverrides = {}): PredictionInputFacts {
  const preset = overrides.preset === undefined ? 'liangshen' : overrides.preset
  return {
    sessionId: 's1',
    ...(preset === undefined ? {} : { agentPreset: preset }),
    running: overrides.running ?? false,
    blank: false,
    removed: false,
    awaitingFirstTurn: false,
    subagentMode: null,
    canPrompt: overrides.canPrompt ?? true,
    draft: overrides.draft ?? '',
    draftRev: overrides.draftRev ?? 5,
    phase: overrides.phase ?? 'plain',
    turn: overrides.turn ?? 1,
    seq: overrides.seq ?? 10,
    turnClosed: (overrides.turnStatus ?? 'closed') === 'closed',
    turnEndReason: overrides.turnEndReason === undefined ? 'completed' : overrides.turnEndReason,
    closingTextPresent: closingHasText(overrides),
    sessionModel: overrides.sessionModel ?? 'deepseek/deepseek-chat',
  }
}

async function makeReadyController(candidates = ['补充单元测试', '运行测试验证', '总结本次改动'], draftRev = 5) {
  const requests: string[] = []
  const box = { candidates: [...candidates] }
  const fetchImpl = ((_url: string, init?: RequestInit) => {
    requests.push(String(init?.body ?? ''))
    return Promise.resolve(okResponse(box.candidates))
  }) as unknown as typeof fetch
  const controller = new PredictionClientController(
    { locale: { getLocale: () => ({ active: 'zh' }) } } as unknown as Context,
    () => ({ promptPrediction: true, predictionCandidates: 3 }),
    { fetchImpl, addKeyListener: () => () => {}, isLiangShenSession: () => true, storage: memoryStorage() },
  )
  cleanups.push(() => { controller.dispose() })
  const fake = makeFakeActions(draftRev)
  return { controller, fake, requests, box }
}

async function primeTurn(controller: PredictionClientController, fake: ReturnType<typeof makeFakeActions>, overrides: MountOverrides = {}) {
  await act(async () => {
    controller.observe(factsFor(overrides), fake.actions, 'prime-' + String(overrides.turn ?? 1))
    await flushMicrotasks()
  })
}

function mountTurns(build: () => PredictionTurnTailProps[]) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  const render = () => {
    const items = build()
    act(() => {
      root.render(
        <div>
          {items.map((props, index) => (
            <div key={index} data-slot-index={index} data-turn-number={props.turn.turn}>
              <PredictionTurnTail {...props} />
            </div>
          ))}
        </div>,
      )
    })
  }
  render()
  return { container, render }
}

function countDocks(container: HTMLElement): number {
  return container.querySelectorAll('[data-testid="liangshen-prediction-turn-tail"]').length
}

describe('liangshen prediction turn tail component', () => {
  it('user sees candidates only on the matching latest completed turn tail and never stacked on historical or open turns', async () => {
    // Given: turn 1 tail mounted alone while controller holds suggestions for latest completed turn 1
    const { controller, fake } = await makeReadyController()
    await primeTurn(controller, fake, { turn: 1, seq: 10 })
    let latestProps = [makeProps(controller, fake.actions, { turn: 1, seq: 10 })]
    const view = mountTurns(() => latestProps)
    // When: turn 2 completes, its tail mounts alongside turn 1, and turn 2 suggestions resolve
    const initialPerTurn = Array.from(view.container.querySelectorAll('[data-turn-number]')).map(
      node => node.querySelectorAll('[data-testid="liangshen-prediction-turn-tail"]').length,
    )
    latestProps = [makeProps(controller, fake.actions, { turn: 1, seq: 10 }), makeProps(controller, fake.actions, { turn: 2, seq: 20 })]
    await act(async () => {
      view.render()
      await flushMicrotasks()
    })
    const afterTurn2PerTurn = Array.from(view.container.querySelectorAll('[data-turn-number]')).map(
      node => node.querySelectorAll('[data-testid="liangshen-prediction-turn-tail"]').length,
    )
    // Then: turn 1 alone showed initially; after turn 2 settles candidates live only on turn 2 and never stack on turn 1
    expect(initialPerTurn).toEqual([1])
    expect(afterTurn2PerTurn).toEqual([0, 1])
    expect(countDocks(view.container)).toBe(1)
    // When: controller holds a ready snapshot for turn 3 but the rendered tail has open status
    await primeTurn(controller, fake, { turn: 3, seq: 30 })
    latestProps = [makeProps(controller, fake.actions, { turn: 3, seq: 30, turnStatus: 'open' })]
    view.render()
    // Then: a non-closed turn tail never renders suggestions
    expect(countDocks(view.container)).toBe(0)
  })

  it('user sees lightweight header icon and title, borderless arrow items without numbers or kbd, and icon dismiss sends nothing', async () => {
    // Given: three candidates visible on turn 1
    const { controller, fake } = await makeReadyController()
    await primeTurn(controller, fake, { turn: 1, seq: 10 })
    const view = mountTurns(() => [makeProps(controller, fake.actions, { turn: 1, seq: 10 })])
    // When: the turn-tail suggestions render and user clicks the icon close button
    const dock = view.container.querySelector('[data-testid="liangshen-prediction-turn-tail"]') as HTMLElement
    const heading = dock.querySelector('[data-dsh-part="prediction-hint"]') as HTMLElement
    const dismiss = dock.querySelector('button[aria-label="' + zh['prediction.dismiss'] + '"]') as HTMLButtonElement
    const items = Array.from(dock.querySelectorAll('button[data-dsh-part="prediction-item"]')) as HTMLButtonElement[]
    const allKbdCount = dock.querySelectorAll('kbd').length
    const activeClasses = items.map(item => ({ cls: item.className, active: item.getAttribute('data-active') }))
    act(() => {
      dismiss.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // Then: no kbd/number badges; header has icon and 下一步建议 with tooltip; close and candidates have arrows, tabindex 0 and aria-keyshortcuts
    expect(dock.getAttribute('data-dsh-plugin')).toBe('liangshen')
    expect(dock.getAttribute('data-dsh-part')).toBe('prediction-dock')
    expect(dock.getAttribute('aria-keyshortcuts')).toBe('Alt+ArrowUp Alt+ArrowDown Alt+Enter Escape')
    expect(allKbdCount).toBe(0)
    expect(heading.textContent).toBe('下一步建议')
    expect(heading.querySelector('svg[aria-hidden="true"]') !== null).toBe(true)
    expect(heading.title).toContain('Alt+Enter')
    expect(dismiss.querySelector('svg[aria-hidden="true"]') !== null).toBe(true)
    expect(dismiss.tabIndex).toBe(0)
    expect(dismiss.getAttribute('aria-keyshortcuts')).toBe('Escape')
    expect(dismiss.title).toContain('Esc')
    expect(items).toHaveLength(3)
    expect(items.map(item => item.textContent)).toEqual(['补充单元测试', '运行测试验证', '总结本次改动'])
    expect(items.every(item => item.tabIndex === 0)).toBe(true)
    expect(items.every(item => item.getAttribute('aria-keyshortcuts') === 'Alt+Enter')).toBe(true)
    expect(items.every(item => item.title.includes('Alt+Enter'))).toBe(true)
    expect(items.every(item => item.querySelector('svg.' + css.sendIcon + '[aria-hidden="true"]') !== null)).toBe(true)
    expect(activeClasses.map(entry => entry.active)).toEqual(['true', 'false', 'false'])
    expect(activeClasses[0]?.cls).toBe(css.itemActive)
    expect(activeClasses[1]?.cls).toBe(css.item)
    expect(items[0]?.querySelector('.' + css.text)?.className).toBe(css.text)
    expect(countDocks(view.container)).toBe(0)
    expect(fake.insertCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
  })

  it('user candidates and close button are Tab-focusable, native Enter click sends once without window double fire, and menu Escape dismisses', async () => {
    // Given: visible candidates and a real window capture key listener with default guards
    const { controller, fake } = await makeReadyController()
    await primeTurn(controller, fake, { turn: 1, seq: 10 })
    cleanups.push(defaultAddKeyListener(event => { controller.handleKey(event) }))
    const view = mountTurns(() => [makeProps(controller, fake.actions, { turn: 1, seq: 10 })])
    const buttons = view.container.querySelectorAll('button[data-dsh-part="prediction-item"]')
    const second = buttons[1] as HTMLButtonElement
    // When: candidate receives focus (as after Tab) and then native Enter activation click runs after an un-prevented keydown
    act(() => { second.focus() })
    const focusedElement = document.activeElement
    const activeAfterFocus = view.container.querySelector('[data-active="true"]')?.getAttribute('data-index')
    const enterKey = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })
    act(() => { second.dispatchEvent(enterKey) })
    // Native button activation on Enter produces click only because keydown was not prevented
    if (!enterKey.defaultPrevented) {
      act(() => { second.click() })
    }
    const submitsAfterNativeEnter = fake.submitCalls.length
    // Second Enter on the now-detached button cannot send again
    const secondEnter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })
    act(() => { second.dispatchEvent(secondEnter) })
    // When: fresh candidates render, focus close button, and press Escape inside menu
    const revNow = fake.state.draftRev
    await primeTurn(controller, fake, { turn: 2, seq: 20, draftRev: revNow })
    const nextProps = makeProps(controller, fake.actions, { turn: 2, seq: 20, draftRev: revNow })
    const container2 = document.createElement('div')
    document.body.append(container2)
    const root2 = createRoot(container2)
    roots.push(root2)
    act(() => { root2.render(<PredictionTurnTail {...nextProps} />) })
    const closeButton = container2.querySelector('button[aria-label="' + zh['prediction.dismiss'] + '"]') as HTMLButtonElement
    act(() => { closeButton.focus() })
    const escOnClose = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })
    act(() => { closeButton.dispatchEvent(escOnClose) })
    // Then: Tab focus reached candidate and updated active item; native Enter path sent once; Esc on menu close button dismissed without sending
    expect(focusedElement).toBe(second)
    expect(activeAfterFocus).toBe('1')
    expect(enterKey.defaultPrevented).toBe(false)
    expect(submitsAfterNativeEnter).toBe(1)
    expect(fake.submitCalls).toEqual(['运行测试验证'])
    expect(fake.insertCalls).toEqual(['运行测试验证'])
    expect(secondEnter.defaultPrevented).toBe(false)
    expect(closeButton.tabIndex).toBe(0)
    expect(escOnClose.defaultPrevented).toBe(true)
    expect(container2.querySelectorAll('[data-testid="liangshen-prediction-turn-tail"]')).toHaveLength(0)
    expect(fake.submitCalls).toEqual(['运行测试验证'])
  })

  it('user clicking a candidate sends it once via public InputActions without setDraft, and late repeat click cannot resend', async () => {
    // Given: three candidates visible and empty draft
    const { controller, fake } = await makeReadyController()
    await primeTurn(controller, fake, { turn: 1, seq: 10 })
    const view = mountTurns(() => [makeProps(controller, fake.actions, { turn: 1, seq: 10 })])
    // When: user clicks the second candidate and then dispatches another click on the same button reference
    const buttons = view.container.querySelectorAll('button[data-dsh-part="prediction-item"]')
    const second = buttons[1] as HTMLButtonElement
    expect(fake.submitCalls).toEqual([])
    act(() => {
      second.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    act(() => {
      second.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // Then: candidate text was inserted once and submitted once, never setDraft, and menu closed immediately
    expect(fake.insertCalls).toEqual(['运行测试验证'])
    expect(fake.submitCalls).toEqual(['运行测试验证'])
    expect(fake.setDraftCalls).toEqual([])
    expect(countDocks(view.container)).toBe(0)
  })

  it('user Alt+Enter sends active candidate once, Alt+ArrowDown switches active, and second Alt+Enter does not send twice', async () => {
    // Given: visible menu on turn 1 with a real window capture key listener and an official bubble Esc listener
    const { controller, fake } = await makeReadyController()
    await primeTurn(controller, fake, { turn: 1, seq: 10 })
    const removeCapture = defaultAddKeyListener(event => { controller.handleKey(event) })
    cleanups.push(removeCapture)
    const officialEscapes: string[] = []
    const officialBubble = (event: KeyboardEvent): void => {
      if (event.code === 'Escape' && !event.defaultPrevented) officialEscapes.push(event.code)
    }
    window.addEventListener('keydown', officialBubble)
    cleanups.push(() => { window.removeEventListener('keydown', officialBubble) })
    let currentOverrides: MountOverrides = { turn: 1, seq: 10 }
    const view = mountTurns(() => [makeProps(controller, fake.actions, currentOverrides)])
    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    editor.setAttribute('data-composer-input', 'true')
    view.container.append(editor)
    // When: Alt+ArrowDown moves active index, then Alt+Enter twice sends once
    const altDown = new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', altKey: true, bubbles: true, cancelable: true })
    act(() => { editor.dispatchEvent(altDown) })
    const activeIndex = view.container.querySelector('[data-active="true"]')?.getAttribute('data-index')
    const altEnter1 = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', altKey: true, bubbles: true, cancelable: true })
    act(() => { editor.dispatchEvent(altEnter1) })
    const afterFirstCount = countDocks(view.container)
    const altEnter2 = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', altKey: true, bubbles: true, cancelable: true })
    act(() => { editor.dispatchEvent(altEnter2) })
    // Then: active moved to index 1 and Alt+Enter sent 运行测试验证 exactly once without reaching a second send
    expect(altDown.defaultPrevented).toBe(true)
    expect(activeIndex).toBe('1')
    expect(altEnter1.defaultPrevented).toBe(true)
    expect(afterFirstCount).toBe(0)
    expect(altEnter2.defaultPrevented).toBe(false)
    expect(fake.insertCalls).toEqual(['运行测试验证'])
    expect(fake.submitCalls).toEqual(['运行测试验证'])
    expect(fake.setDraftCalls).toEqual([])
    // When: suggestions are primed again for turn 2 and user presses Escape
    const revAfterSend = fake.state.draftRev
    currentOverrides = { turn: 2, seq: 20, draftRev: revAfterSend }
    view.render()
    await primeTurn(controller, fake, { turn: 2, seq: 20, draftRev: revAfterSend })
    view.render()
    const beforeEscCount = countDocks(view.container)
    const esc = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })
    act(() => { editor.dispatchEvent(esc) })
    // Then: Esc consumed once, closed turn 2 menu, and never reached official bubble stop listener or sent draft
    expect(beforeEscCount).toBe(1)
    expect(esc.defaultPrevented).toBe(true)
    expect(officialEscapes).toEqual([])
    expect(countDocks(view.container)).toBe(0)
    expect(fake.submitCalls).toEqual(['运行测试验证'])
  })

  it('user renders nothing when running, draft non-empty, submitting, permission denied or non-liangshen despite stale store', async () => {
    // Given: pre-populated visible store for turn 1
    const cases: MountOverrides[] = [
      { running: true },
      { draft: '用户已经输入了内容', draftRev: 6 },
      { phase: 'submitting' },
      { canPrompt: false },
      { preset: 'standard' },
    ]
    const counts: number[] = []
    // When: each ineligible render is mounted with store still holding visible turn 1 snapshot
    for (const entry of cases) {
      const { controller, fake } = await makeReadyController()
      await primeTurn(controller, fake, { turn: 1, seq: 10 })
      const view = mountTurns(() => [makeProps(controller, fake.actions, entry)])
      counts.push(countDocks(view.container))
    }
    // Then: none of the ineligible states shows a candidate menu
    expect(counts).toEqual([0, 0, 0, 0, 0])
  })

  it('user component render and observe refuse every non-completed reason and closing-less textless turn without displacing prior reply', async () => {
    // Given: non-qualifying tail shapes for turn 2 following a valid completed turn 1
    const badShapes: MountOverrides[] = [
      { turn: 2, seq: 20, turnEndReason: 'aborted' },
      { turn: 2, seq: 20, turnEndReason: 'error' },
      { turn: 2, seq: 20, turnEndReason: 'blocked' },
      { turn: 2, seq: 20, turnEndReason: 'interrupted' },
      { turn: 2, seq: 20, turnEndReason: 'max-tokens' },
      { turn: 2, seq: 20, turnEndReason: '' },
      { turn: 2, seq: 20, closingNull: true },
      { turn: 2, seq: 20, closingTextPresent: false },
      { turn: 2, seq: 20, turnStatus: 'open' },
    ]
    const freshResults: Array<{ requests: number; docks: number }> = []
    // When: each bad shape mounts alone on fresh controllers, then each mounts beside turn 1 that already has candidates
    for (const shape of badShapes) {
      const fresh = await makeReadyController()
      await primeTurn(fresh.controller, fresh.fake, shape)
      const singleView = mountTurns(() => [makeProps(fresh.controller, fresh.fake.actions, shape)])
      freshResults.push({ requests: fresh.requests.length, docks: countDocks(singleView.container) })
    }
    const pairedTurn1Docks: number[] = []
    const pairedTurn2Docks: number[] = []
    const pairedRequests: number[] = []
    for (const shape of badShapes) {
      const paired = await makeReadyController()
      await primeTurn(paired.controller, paired.fake, { turn: 1, seq: 10 })
      const latestProps = [makeProps(paired.controller, paired.fake.actions, { turn: 1, seq: 10 }), makeProps(paired.controller, paired.fake.actions, shape)]
      const view = mountTurns(() => latestProps)
      await act(async () => { await flushMicrotasks() })
      const wrappers = Array.from(view.container.querySelectorAll('[data-turn-number]'))
      pairedTurn1Docks.push(wrappers[0]?.querySelectorAll('[data-testid="liangshen-prediction-turn-tail"]').length ?? -1)
      pairedTurn2Docks.push(wrappers[1]?.querySelectorAll('[data-testid="liangshen-prediction-turn-tail"]').length ?? -1)
      pairedRequests.push(paired.requests.length)
    }
    // Then: none of the bad shapes requests or renders, and each leaves turn 1 suggestions intact with zero extra requests
    expect(freshResults).toEqual(badShapes.map(() => ({ requests: 0, docks: 0 })))
    expect(pairedTurn1Docks).toEqual(badShapes.map(() => 1))
    expect(pairedTurn2Docks).toEqual(badShapes.map(() => 0))
    expect(pairedRequests).toEqual(badShapes.map(() => 1))
  })

  it('user modelSelection next switch in follow mode collapses old suggestions and loads new model suggestions for current turn', async () => {
    // Given: follow-mode turn 1 tail mounted with model A suggestions visible
    const { controller, fake, requests, box } = await makeReadyController(['模型 A 的建议', '模型 A 备选'])
    let currentOverrides: MountOverrides = { turn: 1, seq: 10, sessionModel: 'p/model-a' }
    await primeTurn(controller, fake, currentOverrides)
    const view = mountTurns(() => [makeProps(controller, fake.actions, currentOverrides)])
    const initialTexts = Array.from(view.container.querySelectorAll('button[data-dsh-part="prediction-item"]')).map(n => n.textContent)
    // When: modelSelection.next switches to model B and server returns B suggestions
    box.candidates = ['模型 B 的建议', '模型 B 备选']
    currentOverrides = { turn: 1, seq: 10, sessionModel: 'p/model-b' }
    await act(async () => {
      view.render()
      await flushMicrotasks()
    })
    // Then: old model A suggestions were replaced by model B suggestions on the same turn and two POSTs ran total
    expect(initialTexts.some(text => text?.includes('模型 A 的建议'))).toBe(true)
    expect(requests).toHaveLength(2)
    expect(countDocks(view.container)).toBe(1)
    const afterTexts = Array.from(view.container.querySelectorAll('button[data-dsh-part="prediction-item"]')).map(n => n.textContent)
    expect(afterTexts.some(text => text?.includes('模型 B 的建议'))).toBe(true)
    expect(afterTexts.some(text => text?.includes('模型 A 的建议'))).toBe(false)
  })

  it('user window shortcuts ignore input select button anchor other editable menu modal popover and fire only from body or composer', async () => {
    // Given: visible candidates on turn 1 and a real window capture key listener with default guards
    const { controller, fake } = await makeReadyController()
    await primeTurn(controller, fake, { turn: 1, seq: 10 })
    cleanups.push(defaultAddKeyListener(event => { controller.handleKey(event) }))

    const sandbox = document.createElement('div')
    document.body.append(sandbox)
    const makeEl = (tag: string, attrs: Record<string, string> = {}, parent?: HTMLElement): HTMLElement => {
      const el = document.createElement(tag)
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
      ;(parent ?? sandbox).append(el)
      return el
    }
    const input = makeEl('input', { type: 'text' })
    const textarea = makeEl('textarea')
    const select = makeEl('select')
    makeEl('option', {}, select)
    const button = makeEl('button')
    const anchor = makeEl('a', { href: '#x', tabindex: '0' })
    const otherEditable = makeEl('div', { contenteditable: 'true', tabindex: '0' })
    const menuItem = makeEl('div', { role: 'menuitem', tabindex: '0' }, makeEl('div', { role: 'menu' }))
    const modalButton = makeEl('button', { tabindex: '0' }, makeEl('div', { role: 'dialog', 'aria-modal': 'true' }))
    const popoverChild = makeEl('span', { tabindex: '0' }, makeEl('div', { popover: '' }))
    const blockedTargets = [input, textarea, select, button, anchor, otherEditable, menuItem, modalButton, popoverChild]

    // When: Alt+Enter, Alt+ArrowDown, and Escape are dispatched from each blocked element with focus
    const preventedOnBlocked: boolean[] = []
    for (const el of blockedTargets) {
      try { (el as HTMLElement).focus() } catch {}
      for (const init of [
        { key: 'Enter', code: 'Enter', altKey: true },
        { key: 'ArrowDown', code: 'ArrowDown', altKey: true },
        { key: 'Escape', code: 'Escape' },
      ]) {
        const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true })
        act(() => { el.dispatchEvent(event) })
        preventedOnBlocked.push(event.defaultPrevented)
      }
      // Also direct controller call with empty guards to isolate target guard itself
      let directPrevented = false
      controller.handleKey({
        key: 'Enter', code: 'Enter', target: el, altKey: true, ctrlKey: false, metaKey: false, shiftKey: false,
        preventDefault() { directPrevented = true }, stopPropagation() {},
      }, {})
      preventedOnBlocked.push(directPrevented)
    }
    const submitAfterBlocked = fake.submitCalls.length
    const snapshotVisibleAfterBlocked = controller.getSnapshot().visible
    const activeIndexAfterBlocked = controller.getSnapshot().activeIndex

    // When: after removing menu/modal/popover fixtures body and composer targets are tested
    sandbox.remove()
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    const allowedBodyArrow = new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', altKey: true, bubbles: true, cancelable: true })
    act(() => { document.body.dispatchEvent(allowedBodyArrow) })
    const composer = makeEl('div', { contenteditable: 'true', 'data-composer-input': 'true', role: 'textbox', tabindex: '0' }, document.body)
    const composerInner = makeEl('span', {}, composer)
    composerInner.textContent = ''
    try { composer.focus() } catch {}
    // IME composing Alt+Enter inside composer passes through without sending
    const imeAltEnter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', altKey: true, bubbles: true, cancelable: true })
    Object.defineProperty(imeAltEnter, 'isComposing', { value: true })
    act(() => { composer.dispatchEvent(imeAltEnter) })
    const submitAfterIme = fake.submitCalls.length
    // Real Alt+Enter on composer sends the switched active index once
    const composerAltEnter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', altKey: true, bubbles: true, cancelable: true })
    act(() => { composerInner.dispatchEvent(composerAltEnter) })
    // Fresh turn 3 menu then window event while sidebar input is focused must not fire
    const revNow = fake.state.draftRev
    await primeTurn(controller, fake, { turn: 3, seq: 30, draftRev: revNow })
    const sidebarInput = makeEl('input', { type: 'text' }, document.body)
    sidebarInput.focus()
    const windowTargetedWhileInputFocused = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', altKey: true, bubbles: true, cancelable: true })
    act(() => { window.dispatchEvent(windowTargetedWhileInputFocused) })
    sidebarInput.blur()

    // Then: zero blocked dispatches were prevented or sent; body Alt+Down worked; composer Alt+Enter sent once; window event with input focused passed through
    expect(preventedOnBlocked).toEqual(blockedTargets.flatMap(() => [false, false, false, false]))
    expect(submitAfterBlocked).toBe(0)
    expect(snapshotVisibleAfterBlocked).toBe(true)
    expect(activeIndexAfterBlocked).toBe(0)
    expect(allowedBodyArrow.defaultPrevented).toBe(true)
    expect(imeAltEnter.defaultPrevented).toBe(false)
    expect(submitAfterIme).toBe(0)
    expect(composerAltEnter.defaultPrevented).toBe(true)
    expect(fake.submitCalls).toEqual(['运行测试验证'])
    expect(fake.insertCalls).toEqual(['运行测试验证'])
    expect(windowTargetedWhileInputFocused.defaultPrevented).toBe(false)
    expect(fake.submitCalls).toEqual(['运行测试验证'])
  })

  it('user clicking candidate button still sends normally even though buttons block keyboard shortcuts', async () => {
    // Given: visible turn 1 suggestions
    const { controller, fake } = await makeReadyController()
    await primeTurn(controller, fake, { turn: 1, seq: 10 })
    const view = mountTurns(() => [makeProps(controller, fake.actions, { turn: 1, seq: 10 })])
    const candidate = view.container.querySelector('button[data-dsh-part="prediction-item"]') as HTMLButtonElement
    // When: candidate button is clicked with real mouse event
    act(() => { candidate.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    // Then: click adopts and submits once via public actions
    expect(fake.submitCalls).toEqual(['补充单元测试'])
    expect(fake.insertCalls).toEqual(['补充单元测试'])
    expect(countDocks(view.container)).toBe(0)
  })

  it('user manual generation appears only on the latest reply and shows real progress', async () => {
    // Given: manual timing, two completed replies, and a controllable host response
    const requests: string[] = []
    let respond: ((response: Response) => void) | undefined
    const fetchImpl = ((_url: string, init?: RequestInit) => {
      requests.push(String(init?.body ?? ''))
      return new Promise<Response>(resolve => { respond = resolve })
    }) as unknown as typeof fetch
    const controller = new PredictionClientController(
      { locale: { getLocale: () => ({ active: 'zh' }) } } as unknown as Context,
      () => ({ promptPrediction: true, predictionCandidates: 3, predictionTiming: 'manual' }),
      { fetchImpl, isLiangShenSession: () => true },
    )
    cleanups.push(() => { controller.dispose() })
    const fake = makeFakeActions()
    const view = mountTurns(() => [
      makeProps(controller, fake.actions, { turn: 1, seq: 10 }),
      makeProps(controller, fake.actions, { turn: 2, seq: 20 }),
    ])
    await act(async () => { await flushMicrotasks() })
    const manualButtons = view.container.querySelectorAll('[data-testid="liangshen-prediction-manual"] button')
    const latestButton = manualButtons[0] as HTMLButtonElement
    const latestTurnNumber = latestButton.closest('[data-turn-number]')?.getAttribute('data-turn-number')
    // When: the latest reply action is clicked and the host is still working
    act(() => { latestButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    const pendingLabel = latestButton.textContent
    const pendingDisabled = latestButton.disabled
    await act(async () => {
      respond?.(okResponse(['检查回归测试']))
      await flushMicrotasks()
    })
    // Then: only one latest-turn action exists, one request is sent, and ready candidates replace progress
    expect(manualButtons).toHaveLength(1)
    expect(latestTurnNumber).toBe('2')
    expect(requests).toHaveLength(1)
    expect(pendingLabel).toBe(zh['prediction.manualPending'])
    expect(pendingDisabled).toBe(true)
    expect(countDocks(view.container)).toBe(1)
    expect(view.container.textContent).toContain('检查回归测试')
  })
})

describe('prediction retry prompt UI', () => {
  it('user sees retry button after auto retries exhaust and clicking it restores candidates', async () => {
    // Given: fake timers and empty responses for the initial call and its one automatic retry
    vi.useFakeTimers()
    let requests = 0
    const box = { empty: true }
    const fetchImpl = (() => {
      requests += 1
      return Promise.resolve(okResponse(box.empty ? [] : ['重试后的候选一']))
    }) as unknown as typeof fetch
    const controller = new PredictionClientController(
      { locale: { getLocale: () => ({ active: 'zh' }) } } as unknown as Context,
      () => ({ promptPrediction: true, predictionCandidates: 3, predictionTiming: 'turn' }),
      { fetchImpl, isLiangShenSession: () => true, addKeyListener: () => () => {}, storage: memoryStorage() },
    )
    const fake = makeFakeActions(5)
    try {
      const view = mountTurns(() => [makeProps(controller, fake.actions, { turn: 1, seq: 10 })])
      await act(async () => { await flushMicrotasks() })
      const requestsBeforeBackoff = requests
      await act(async () => { await vi.advanceTimersByTimeAsync(PREDICTION_RETRY_DELAY_MS) })
      await act(async () => { await flushMicrotasks() })
      const retryBtn = view.container.querySelector('[data-testid="liangshen-prediction-retry"] button[data-dsh-part="prediction-item"]') as HTMLButtonElement | null
      const manualBtn = view.container.querySelector('[data-testid="liangshen-prediction-manual"]')
      const labelBeforeClick = retryBtn?.textContent ?? ''
      const ariaBeforeClick = retryBtn?.getAttribute('aria-label') ?? ''
      const disabledBeforeClick = retryBtn ? retryBtn.disabled : true
      const docksBeforeClick = countDocks(view.container)
      // When: the user clicks the retry button once responses recover
      box.empty = false
      await act(async () => {
        retryBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        await flushMicrotasks()
      })
      // Then: retry button appeared with localized copy after two failed calls and click restored candidates without reload
      expect(requestsBeforeBackoff).toBe(1)
      expect(retryBtn !== null).toBe(true)
      expect(labelBeforeClick).toBe(zh['prediction.retryGenerate'])
      expect(ariaBeforeClick).toBe(zh['prediction.retryAria'])
      expect(disabledBeforeClick).toBe(false)
      expect(manualBtn).toBeNull()
      expect(docksBeforeClick).toBe(0)
      expect(countDocks(view.container)).toBe(1)
      expect(view.container.textContent).toContain('重试后的候选一')
      expect(view.container.querySelector('[data-testid="liangshen-prediction-retry"]')).toBeNull()
      expect(requests).toBe(3)
    } finally {
      controller.dispose()
      vi.useRealTimers()
    }
  })
})
