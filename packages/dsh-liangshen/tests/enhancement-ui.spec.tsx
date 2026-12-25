// @vitest-environment jsdom

import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { Context } from '@deepseek-ai/cordis'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import {
  EnhancementClientController,
  defaultAddKeyListener,
  type EnhancementInputActionsLike,
} from '../src/client/enhancement.ts'
import {
  EnhancementButton,
  EnhancementPreviewDock,
  type EnhancementButtonProps,
  type EnhancementPreviewDockProps,
} from '../src/client/enhancementOverlay.tsx'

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

function jsonResponse(payload: unknown): Response {
  return { ok: true, status: 200, json: () => Promise.resolve(payload) } as unknown as Response
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await Promise.resolve()
}

function makeFakeActions(initialDraft = '帮我优化缓存策略', initialRev = 4) {
  const state = { draft: initialDraft, draftRev: initialRev, phase: 'plain', occurrences: [] as unknown[] }
  const setDraftCalls: string[] = []
  const submitCalls: number[] = []
  const actions: EnhancementInputActionsLike & { submit(): void } = {
    setDraft(text: string) {
      setDraftCalls.push(text)
      state.draft = text
      state.draftRev += 1
    },
    captureInsertion() {
      return { draftRev: state.draftRev }
    },
    submit() {
      submitCalls.push(state.draftRev)
    },
  }
  return { state, actions, setDraftCalls, submitCalls }
}

interface MountOptions {
  preset?: string | null
  enabled?: boolean
  running?: boolean
  phase?: string
  draft?: string
  occurrences?: number
  menuOpen?: boolean
  locale?: string
  fetchImpl?: typeof fetch
}

function setup(options: MountOptions = {}) {
  const fake = makeFakeActions(options.draft ?? '帮我优化缓存策略', 4)
  fake.state.phase = options.phase ?? 'plain'
  fake.state.occurrences = Array.from({ length: options.occurrences ?? 0 }, (_, i) => ({ id: i }))
  const fetchCalls: string[] = []
  const defaultFetch = ((url: string) => {
    fetchCalls.push(String(url))
    return Promise.resolve(jsonResponse({ ok: true, enhanced: '增强版：分步骤优化缓存命中率并列出边界测试' }))
  }) as unknown as typeof fetch
  const controller = new EnhancementClientController(
    {
      locale: { getLocale: () => ({ active: options.locale ?? 'zh' }) },
    } as unknown as Context,
    () => ({ promptEnhancement: options.enabled ?? true }),
    {
      fetchImpl: options.fetchImpl ?? defaultFetch,
      keyGuards: () => ({ menuOpen: options.menuOpen ?? false }),
      addKeyListener: listener => {
        window.addEventListener('keydown', listener, true)
        return () => { window.removeEventListener('keydown', listener, true) }
      },
    },
  )
  cleanups.push(() => { controller.dispose() })
  return { controller, fake, fetchCalls }
}

function propsFor(controller: EnhancementClientController, fake: ReturnType<typeof makeFakeActions>, options: MountOptions) {
  const session = {
    sessionId: 's1',
    running: options.running ?? false,
    removed: false,
    subagent: null,
  } as unknown as SessionSnapshot
  const input = {
    draft: fake.state.draft,
    draftRev: fake.state.draftRev,
    phase: fake.state.phase,
    occurrences: fake.state.occurrences,
    attachmentIds: [],
    queue: [],
  } as unknown as InputState
  const preset = options.preset === undefined ? 'liangshen' : options.preset
  return {
    enhancement: controller.face(),
    sessionId: 's1',
    inputActions: fake.actions,
    useInput: ((sel: (value: InputState) => unknown) => sel(input)) as never,
    useSession: ((sel: (value: SessionSnapshot) => unknown) => sel(session)) as never,
    useProjection: ((key: string) => (key === 'agentPreset' ? preset : undefined)) as never,
    useAccess: (() => true) as never,
  }
}

function mountPair(controller: EnhancementClientController, fake: ReturnType<typeof makeFakeActions>, options: MountOptions = {}) {
  const buttonHost = document.createElement('div')
  const dockHost = document.createElement('div')
  document.body.append(buttonHost, dockHost)
  const buttonRoot = createRoot(buttonHost)
  const dockRoot = createRoot(dockHost)
  roots.push(buttonRoot, dockRoot)
  const render = (nextOptions: MountOptions = options): void => {
    const props = propsFor(controller, fake, { ...options, ...nextOptions })
    act(() => {
      buttonRoot.render(<EnhancementButton {...(props as unknown as EnhancementButtonProps)} />)
      dockRoot.render(<EnhancementPreviewDock {...(props as unknown as EnhancementPreviewDockProps)} />)
    })
  }
  render(options)
  return { buttonHost, dockHost, render }
}

async function renderSettled(run: () => void): Promise<void> {
  await act(async () => {
    run()
    await flushMicrotasks()
  })
}

describe('liangshen enhancement overlay components', () => {
  it('user sees button preview original and enhanced text and Apply writes draft without submit', async () => {
    // Given: a liangshen session with a plain non-empty draft and an enabled setting
    const { controller, fake } = setup()
    const view = mountPair(controller, fake)
    const button = view.buttonHost.querySelector('button[data-testid="liangshen-enhancement-button"]') as HTMLButtonElement | null
    // When: clicking enhance, inspecting preview, and then clicking Apply
    await renderSettled(() => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const dockAfterPreview = view.dockHost.querySelector('[data-testid="liangshen-enhancement-dock"]')
    const originalText = view.dockHost.querySelector('[data-dsh-part="enhancement-original"]')?.textContent
    const enhancedText = view.dockHost.querySelector('[data-dsh-part="enhancement-enhanced"]')?.textContent
    const draftBeforeApply = fake.state.draft
    const applyButton = view.dockHost.querySelector('button[data-testid="liangshen-enhancement-apply"]') as HTMLButtonElement | null
    await renderSettled(() => {
      applyButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // Then: response only previewed until Apply replaced draft via setDraft and never submitted
    expect(button).toBeInstanceOf(HTMLButtonElement)
    expect(button?.disabled).toBe(false)
    expect(dockAfterPreview?.getAttribute('data-dsh-plugin')).toBe('liangshen')
    expect(dockAfterPreview?.getAttribute('data-status')).toBe('preview')
    expect(originalText).toBe('帮我优化缓存策略')
    expect(enhancedText).toBe('增强版：分步骤优化缓存命中率并列出边界测试')
    expect(draftBeforeApply).toBe('帮我优化缓存策略')
    expect(fake.setDraftCalls).toEqual(['增强版：分步骤优化缓存命中率并列出边界测试'])
    expect(fake.submitCalls).toEqual([])
    expect(view.dockHost.querySelector('[data-testid="liangshen-enhancement-dock"]')).toBeNull()
  })

  it('user hides enhancement UI completely on non-liangshen preset and when setting is off', () => {
    // Given: non-liangshen and disabled-config contexts
    const other = setup({ preset: 'standard' })
    const otherView = mountPair(other.controller, other.fake, { preset: 'standard' })
    const disabled = setup({ enabled: false })
    const disabledView = mountPair(disabled.controller, disabled.fake, { enabled: false })
    const nullPreset = setup({ preset: null })
    const nullPresetView = mountPair(nullPreset.controller, nullPreset.fake, { preset: null })
    // When: querying rendered buttons and docks
    const counts = [
      otherView.buttonHost.querySelectorAll('button').length,
      otherView.dockHost.querySelectorAll('[data-testid="liangshen-enhancement-dock"]').length,
      disabledView.buttonHost.querySelectorAll('button').length,
      disabledView.dockHost.querySelectorAll('[data-testid="liangshen-enhancement-dock"]').length,
      nullPresetView.buttonHost.querySelectorAll('button').length,
    ]
    // Then: nothing renders and no fetch is triggered for other presets or disabled setting
    expect(counts).toEqual([0, 0, 0, 0, 0])
    expect(other.fetchCalls).toEqual([])
    expect(disabled.fetchCalls).toEqual([])
    expect(nullPreset.fetchCalls).toEqual([])
  })

  it('user button is disabled and issues no request while running empty menu open or chip attached', async () => {
    // Given: ineligible composer states on an otherwise liangshen session
    const cases: MountOptions[] = [
      { running: true },
      { draft: '' },
      { draft: '   ' },
      { menuOpen: true },
      { occurrences: 2 },
      { phase: 'adjudicating' },
      { phase: 'submitting' },
    ]
    const disabledStates: boolean[] = []
    let totalFetch = 0
    // When: rendering each state and clicking the button element
    for (const entry of cases) {
      const ctx = setup(entry)
      const view = mountPair(ctx.controller, ctx.fake, entry)
      const button = view.buttonHost.querySelector('button') as HTMLButtonElement | null
      await renderSettled(() => {
        button?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      disabledStates.push(button?.disabled === true)
      totalFetch += ctx.fetchCalls.length
    }
    // Then: every button is disabled and zero host enhancement requests were sent
    expect(disabledStates).toEqual(cases.map(() => true))
    expect(totalFetch).toBe(0)
  })

  it('user Escape and Cancel close preview without editing draft while IME Escape stays in editor', async () => {
    // Given: a visible preview on a draft with a mounted window key listener
    const { controller, fake } = setup()
    cleanups.push(defaultAddKeyListener(event => { controller.handleKey(event) }))
    const view = mountPair(controller, fake)
    const button = view.buttonHost.querySelector('button') as HTMLButtonElement
    await renderSettled(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // When: pressing composing Escape then plain Escape on window
    const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })
    Object.defineProperty(imeEsc, 'isComposing', { value: true })
    act(() => { window.dispatchEvent(imeEsc) })
    const afterImeCount = view.dockHost.querySelectorAll('[data-testid="liangshen-enhancement-dock"]').length
    const plainEsc = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })
    act(() => { window.dispatchEvent(plainEsc) })
    // Then: IME Escape keeps preview open; plain Escape closes it and draft is unchanged
    expect(afterImeCount).toBe(1)
    expect(imeEsc.defaultPrevented).toBe(false)
    expect(plainEsc.defaultPrevented).toBe(true)
    expect(view.dockHost.querySelectorAll('[data-testid="liangshen-enhancement-dock"]')).toHaveLength(0)
    expect(fake.state.draft).toBe('帮我优化缓存策略')
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
    // Given: a newly reopened preview for the same draft
    await renderSettled(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const cancelButton = view.dockHost.querySelector('button[data-dsh-part="enhancement-dismiss"]')
    // When: clicking the Cancel button
    await renderSettled(() => {
      cancelButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // Then: Cancel closes the preview without editing or submitting the draft
    expect(view.dockHost.querySelectorAll('[data-testid="liangshen-enhancement-dock"]')).toHaveLength(0)
    expect(fake.state.draft).toBe('帮我优化缓存策略')
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
  })

  it('user editing draft after preview marks stale disables apply and falls back to English without a registered ru dictionary', async () => {
    // Given: a Russian-locale session without the separate dsh-i18n ru bundle
    const { controller, fake } = setup({ locale: 'ru-RU' })
    const view = mountPair(controller, fake, { locale: 'ru-RU' })
    const button = view.buttonHost.querySelector('button') as HTMLButtonElement
    await renderSettled(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // When: user changes the editor draft and re-renders with the new draft
    fake.state.draft = 'Другой черновик пользователя'
    fake.state.draftRev = 5
    await renderSettled(() => {
      view.render({ draft: 'Другой черновик пользователя' })
    })
    const dock = view.dockHost.querySelector('[data-testid="liangshen-enhancement-dock"]')
    // Then: dock shows the package's English fallback, no apply button, and the preserved draft
    expect(dock?.getAttribute('data-status')).toBe('stale')
    expect(dock?.querySelector('[data-dsh-part="enhancement-status"]')?.textContent).toContain('Draft or session state changed')
    expect(view.dockHost.querySelector('[data-testid="liangshen-enhancement-apply"]')).toBeNull()
    expect(fake.state.draft).toBe('Другой черновик пользователя')
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
  })
})