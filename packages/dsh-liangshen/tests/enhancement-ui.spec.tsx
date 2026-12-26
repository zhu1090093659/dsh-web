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
import css from '../src/client/enhancement.module.css'
import { zh } from '../src/client/locales.ts'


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

  it('user button explains ineligible states while menu open remains clickable', async () => {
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
      if (entry.draft === '') expect(button?.title).toBe(zh['enhancement.disabledEmpty'])
      if (entry.running === true) expect(button?.title).toBe(zh['enhancement.disabledRunning'])
      if (entry.menuOpen === true) expect(button?.title).toBe(zh['enhancement.buttonAria'])
      totalFetch += ctx.fetchCalls.length
    }
    // Then: only the menu case stays enabled and sends one host enhancement request
    expect(disabledStates).toEqual([true, true, true, false, true, true, true])
    expect(totalFetch).toBe(1)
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

  it('user enhancement button shows short localized label, non-emoji icon, accessible name, and clear busy state with cancel', async () => {
    // Given: a deferred enhancement fetch so the request stays in loading until released
    const deferred = Promise.withResolvers<Response>()
    let requestSignal: AbortSignal | undefined
    const fetchImpl = ((_url: string, init: RequestInit = {}) => {
      requestSignal = init.signal ?? undefined
      return deferred.promise
    }) as unknown as typeof fetch
    const { controller, fake } = setup({ fetchImpl })
    const view = mountPair(controller, fake)
    const button = view.buttonHost.querySelector('button[data-testid="liangshen-enhancement-button"]') as HTMLButtonElement
    const idleLabel = button.textContent
    const idleAria = button.getAttribute('aria-label')
    const idleHasIcon = button.querySelector('svg[aria-hidden="true"]') !== null
    // When: user clicks enhance and loading starts
    await renderSettled(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const busyLabel = button.textContent
    const busyAria = button.getAttribute('aria-busy')
    const busyDisabled = button.disabled
    const hasBusySvg = button.querySelector('svg[aria-hidden="true"]') !== null
    const dock = view.dockHost.querySelector('[data-testid="liangshen-enhancement-dock"]')
    const status = view.dockHost.querySelector('[data-dsh-part="enhancement-status"]')
    const placeholder = view.dockHost.querySelector('[data-testid="liangshen-enhancement-loading"]')
    const applyDuringLoad = view.dockHost.querySelector('[data-testid="liangshen-enhancement-apply"]')
    const cancel = view.dockHost.querySelector('button[data-dsh-part="enhancement-dismiss"]') as HTMLButtonElement
    // Then: idle button had short label, icon, and accessible name; busy button, status region, spinner box, and cancel show loading
    expect(idleLabel).toBe('增强')
    expect(idleAria).toBe('增强提示词')
    expect(idleHasIcon).toBe(true)
    expect(busyLabel).toBe('增强中…')
    expect(busyAria).toBe('true')
    expect(busyDisabled).toBe(true)
    expect(hasBusySvg).toBe(true)
    expect(dock?.getAttribute('data-status')).toBe('loading')
    expect(dock?.getAttribute('aria-busy')).toBe('true')
    expect(status?.getAttribute('role')).toBe('status')
    expect(status?.textContent).toBe(zh['enhancement.buttonBusy'])
    expect(placeholder?.textContent).toBe('增强中…')
    expect(applyDuringLoad).toBeNull()
    expect(cancel.disabled).toBe(false)
    // When: user cancels from the preview and the network later resolves anyway
    await renderSettled(() => {
      cancel.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await renderSettled(() => {
      deferred.resolve(jsonResponse({ ok: true, enhanced: '迟到的增强结果' }))
    })
    // Then: cancel aborted the request, closed the dock, and the late response neither reopened nor changed draft
    expect(requestSignal?.aborted).toBe(true)
    expect(view.dockHost.querySelector('[data-testid="liangshen-enhancement-dock"]')).toBeNull()
    expect(button.getAttribute('aria-busy')).toBe('false')
    expect(button.textContent).toBe('增强')
    expect(fake.state.draft).toBe('帮我优化缓存策略')
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
  })

  it('user enhancement preview pairs two scrollable text columns with reachable actions and responsive grid CSS', async () => {
    // Given: a visible preview produced from a long original draft
    const longDraft = '请优化缓存策略并补充边界测试，'.repeat(30)
    const { controller, fake } = setup({ draft: longDraft })
    const view = mountPair(controller, fake, { draft: longDraft })
    const button = view.buttonHost.querySelector('button[data-testid="liangshen-enhancement-button"]') as HTMLButtonElement
    await renderSettled(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // When: preview renders and we inspect column structure, text classes, and action placement
    const dock = view.dockHost.querySelector('[data-testid="liangshen-enhancement-dock"]')
    const original = view.dockHost.querySelector('[data-dsh-part="enhancement-original"]')
    const enhanced = view.dockHost.querySelector('[data-dsh-part="enhancement-enhanced"]')
    const apply = view.dockHost.querySelector('button[data-testid="liangshen-enhancement-apply"]') as HTMLButtonElement
    const cancel = view.dockHost.querySelector('button[data-dsh-part="enhancement-dismiss"]') as HTMLButtonElement
    const originalColumn = original?.parentElement
    const enhancedColumn = enhanced?.parentElement
    const compareBox = originalColumn?.parentElement
    // Then: two separate sibling columns hold pre text blocks with shared scroll class; actions sit outside scrolling text
    expect(dock?.getAttribute('data-status')).toBe('preview')
    expect(original?.tagName).toBe('PRE')
    expect(enhanced?.tagName).toBe('PRE')
    expect(original?.className).toBe(css.text)
    expect(enhanced?.className).toBe(css.text)
    expect(originalColumn === enhancedColumn).toBe(false)
    expect(enhancedColumn?.parentElement).toBe(compareBox)
    expect(compareBox?.className).toBe(css.compare)
    expect(original?.textContent).toBe(longDraft)
    expect(apply.disabled).toBe(false)
    expect(cancel.disabled).toBe(false)
    expect(enhanced?.contains(apply)).toBe(false)
    expect(compareBox?.contains(apply)).toBe(false)
  })

  it('user enhancement Apply never appears for revision-drifted or other-session previews and never auto-sends', async () => {
    // Given: a ready preview on session s1 at draftRev 4
    const { controller, fake } = setup()
    const view = mountPair(controller, fake)
    const button = view.buttonHost.querySelector('button[data-testid="liangshen-enhancement-button"]') as HTMLButtonElement
    await renderSettled(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // When: only draftRev changes while text stays identical
    fake.state.draftRev = 99
    await renderSettled(() => {
      view.render({})
    })
    const afterRevStatus = view.dockHost.querySelector('[data-testid="liangshen-enhancement-dock"]')?.getAttribute('data-status')
    const afterRevApply = view.dockHost.querySelector('[data-testid="liangshen-enhancement-apply"]')
    // When: a separate preview dock renders for s2 against a snapshot belonging to another session
    await renderSettled(() => {
      controller.request('s1')
    })
    const crossHost = document.createElement('div')
    document.body.append(crossHost)
    const crossRoot = createRoot(crossHost)
    roots.push(crossRoot)
    const crossProps = { ...propsFor(controller, fake, {}), sessionId: 's2' } as unknown as EnhancementPreviewDockProps
    act(() => {
      crossRoot.render(<EnhancementPreviewDock {...crossProps} />)
    })
    // Then: revision drift marks stale without Apply; cross-session dock renders nothing; no draft write or submit happened
    expect(afterRevStatus).toBe('stale')
    expect(afterRevApply).toBeNull()
    expect(crossHost.querySelector('[data-testid="liangshen-enhancement-dock"]')).toBeNull()
    expect(fake.state.draft).toBe('帮我优化缓存策略')
    expect(fake.setDraftCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
  })
})
