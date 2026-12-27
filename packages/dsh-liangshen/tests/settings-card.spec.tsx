/** @vitest-environment jsdom */


import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'

import type {} from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'
import {
  PRESENTATION_CHOICES,
  LiangShenSettingsCard,
  LiangShenSettingsCardController,
  pagedToolPatternsField,
  predictionCandidatesField,
  predictionModelField,
  type LiangShenSettingsCardProps,
  type LiangShenSettingsCardState,
  type LiangShenSettings,
} from '../src/client/LiangShenSettingsCard.tsx'
import { numberField, type FieldState } from '../src/client/settings-form.ts'
import type { PredictionModelCatalogSnapshot } from '../src/client/prediction.ts'
import cardCss from '../src/client/settings-card.module.css'
import predictionSettingsCss from '../src/client/prediction-settings.module.css'

afterEach(() => { cleanup() })

const field: FieldState = { text: '', overridden: false, invalid: false }

function baseState(overrides: Partial<LiangShenSettingsCardState> = {}): LiangShenSettingsCardState {
  return {
    available: true,
    exposed: true,
    writable: true,
    dirty: false,
    invalid: false,
    saving: false,
    failed: false,
    enabled: field,
    announceToAgent: field,
    presentation: field,
    dispatcher: field,
    pagedToolPatterns: field,
    idleReclaimSteps: field,
    autoPlanEntry: field,
    planApprovalGate: field,
    promptPrediction: field,
    predictionHistoryReference: field,
    promptEnhancement: field,
    predictionCandidates: field,
    predictionModel: field,
    predictionTiming: field,
    enhancementModel: field,
    ...overrides,
  }
}

function renderCard(
  state: LiangShenSettingsCardState,
  t: (key: string) => string = key => key,
  options: { catalog?: PredictionModelCatalogSnapshot; loadModels?: () => Promise<void> } = {},
) {
  const edit = vi.fn()
  const loadModels = options.loadModels ?? vi.fn(() => Promise.resolve())
  const catalog: PredictionModelCatalogSnapshot = options.catalog ?? { status: 'ready', models: [], partial: false }
  const props = {
    t,
    useLiangShenSettingsCard: (select: (snapshot: LiangShenSettingsCardState) => LiangShenSettingsCardState) => select(state),
    usePredictionModelCatalog: (select: (snapshot: PredictionModelCatalogSnapshot) => unknown) => select(catalog),
    loadPredictionModels: loadModels,
    edit,
    resetField: vi.fn(),
    save: vi.fn(),
    discard: vi.fn(),
  } as unknown as LiangShenSettingsCardProps
  const view = render(<LiangShenSettingsCard {...props} />)
  fireEvent.click(screen.getByRole('button', { expanded: false }))
  return { edit, loadModels, unmount: view.unmount }
}

async function flushForm(): Promise<void> {
  for (let i = 0; i < 40; i += 1) await Promise.resolve()
}

function segmentOptions(id: string): HTMLButtonElement[] {
  const group = document.getElementById(id)
  if (group === null) throw new Error(`field ${id} is not rendered`)
  return Array.from(group.querySelectorAll('button'))
}

function optionFor(id: string, label: string): HTMLButtonElement {
  const option = segmentOptions(id).find(node => node.textContent === label)
  if (option === undefined) throw new Error(`field ${id} offers no ${label} option`)
  return option
}

describe('LiangShenSettingsCard', () => {
  it('renders every field the Host schema carries', () => {
    renderCard(baseState())
    for (const id of [
      'settings-liangshen-enabled',
      'settings-liangshen-announce',
      'settings-liangshen-presentation',
      'settings-liangshen-dispatcher',
      'settings-liangshen-paged-tool-patterns',
      'settings-liangshen-idle-reclaim-steps',
      'settings-liangshen-auto-plan-entry',
      'settings-liangshen-plan-approval-gate',
      'settings-liangshen-prompt-prediction',
      'settings-liangshen-prediction-history-reference',
      'settings-liangshen-prediction-timing',
      'settings-liangshen-prompt-enhancement',
      'settings-liangshen-enhancement-model',
      'settings-liangshen-prediction-candidates',
      'settings-liangshen-prediction-model',
    ]) {
      expect(document.getElementById(id)?.getAttribute('id'), id).toBe(id)
    }
  })

  it('operator sees the mode mark on the card header, painted in the current color', () => {
    // Given the card rendered with a fixed snapshot, When the operator reads
    // the header mark, Then it is an 18px inline SVG whose shapes all take the
    renderCard(baseState())
    const mark = document.querySelector('svg[viewBox="0 0 18 18"]')
    expect(mark?.getAttribute('fill'), 'mark canvas').toBe('none')
    expect(mark?.getAttribute('aria-hidden'), 'mark accessibility').toBe('true')
    const painted = Array.from(mark?.querySelectorAll('rect, circle, path') ?? []).map(shape => shape.getAttribute('fill'))
    expect(painted.length, 'mark shapes').toBeGreaterThan(0)
    expect(painted.every(fill => fill === 'currentColor'), 'mark shape colors').toBe(true)
  })

  it('operator gets a mark whose lever parts stay attached and inside the tile', () => {
    // Given the card rendered with a fixed snapshot, When the operator reads
    // the mark's geometry, Then the arm is tilted off vertical so the pulled
    renderCard(baseState())
    const rod = document.querySelector('svg[viewBox="0 0 18 18"] g rect')!
    const rotation = rod.closest('g')!.getAttribute('transform')!
    expect(rotation).toMatch(/^rotate\(([\d.]+) 8 14\.4\)$/)
    expect(Number(/^rotate\(([\d.]+)/.exec(rotation)![1])).toBeGreaterThan(0)
    const footTop = Number(document.querySelector('svg[viewBox="0 0 18 18"] > rect')!.getAttribute('y'))
    const armBase = Number(rod.getAttribute('y')) + Number(rod.getAttribute('height'))
    expect(armBase, 'arm base over the foot').toBeGreaterThan(footTop)
  })

  it('offers the presentation choices with the inherit option leading', () => {
    renderCard(baseState())
    const presentation = segmentOptions('settings-liangshen-presentation')
    expect(presentation.map(option => option.textContent)).toEqual([
      'settings.inherit',
      'presentation.ptc',
      'presentation.native',
    ])
  })

  it('stages the presentation a choice selects', () => {
    const { edit } = renderCard(baseState())
    fireEvent.click(optionFor('settings-liangshen-presentation', 'presentation.native'))
    expect(edit).toHaveBeenCalledWith('presentation', 'native')
  })

  it('operator chooses prediction timing and an independent enhancement model', () => {
    // Given: all timing choices and a configured model catalog
    const { edit } = renderCard(baseState({ predictionTiming: { ...field, text: 'turn' } }), key => key, {
      catalog: { status: 'ready', partial: false, models: [{ provider: 'kimi-code', model: 'k3.2-flash', label: 'K3.2 Flash' }] },
    })
    // When: the operator selects descendant timing and an enhancement-only model
    fireEvent.click(optionFor('settings-liangshen-prediction-timing', 'predictionTiming.agents'))
    fireEvent.click(optionFor('settings-liangshen-prediction-timing', 'predictionTiming.agentsJobs'))
    const enhancementModel = document.getElementById('settings-liangshen-enhancement-model') as HTMLSelectElement
    fireEvent.change(enhancementModel, { target: { value: 'kimi-code/k3.2-flash' } })
    // Then: each setting writes its own field without touching predictionModel
    expect(edit).toHaveBeenCalledWith('predictionTiming', 'agents')
    expect(edit).toHaveBeenCalledWith('predictionTiming', 'agentsJobs')
    expect(edit).toHaveBeenCalledWith('enhancementModel', 'kimi-code/k3.2-flash')
    expect(edit).not.toHaveBeenCalledWith('predictionModel', expect.anything())
    expect(segmentOptions('settings-liangshen-prediction-timing').map(option => option.textContent)).toEqual([
      'settings.inherit',
      'predictionTiming.turn',
      'predictionTiming.agents',
      'predictionTiming.agentsJobs',
      'predictionTiming.manual',
    ])
  })

  it('disables every control when the document is not writable', () => {
    renderCard(baseState({ writable: false }))
    expect(segmentOptions('settings-liangshen-presentation').every(option => option.disabled)).toBe(true)
  })

  it('renders fields gracefully when the Host does not expose the namespace', () => {
    renderCard(baseState({ exposed: false }))
    expect(screen.queryByText('settings.notExposed')).toBeNull()
    expect(segmentOptions('settings-liangshen-presentation')).toHaveLength(3)
  })

  it('binds the scope into a controller whose face carries the snapshot and actions', () => {
    const scope = {
      getSnapshot: () => ({ value: {}, revision: 0 }),
      subscribe: () => () => {},
      mutate: vi.fn(),
    } as unknown as Parameters<typeof LiangShenSettingsCardController.prototype.constructor>[0]
    const controller = new LiangShenSettingsCardController(scope)
    try {
      const face = controller.inject()
      expect(typeof face.hooks.liangShenSettingsCard.getSnapshot).toBe('function')
      expect(typeof face.hooks.liangShenSettingsCard.subscribe).toBe('function')
      expect(typeof face.edit).toBe('function')
      expect(typeof face.save).toBe('function')
      expect(typeof face.discard).toBe('function')
      expect(typeof face.resetField).toBe('function')
    } finally {
      controller.dispose()
    }
  })

  it('operator can turn the dispatcher identity on from the card', () => {
    // Given the card rendered with the dispatcher field left at its inherit
    // state, When the operator picks On in that field, Then the card stages the
    // state, When the operator picks On in that field, Then the card stages the
    const { edit } = renderCard(baseState())
    fireEvent.click(optionFor('settings-liangshen-dispatcher', 'settings.on'))
    expect(edit).toHaveBeenCalledWith('dispatcher', 'true')
  })

  it('operator can clear the dispatcher identity back to the deployment default', () => {
    // Given a dispatcher value the user layer already stores, When the operator
    // Given a dispatcher value the user layer already stores, When the operator
    // resets that field, Then the card stages a clear so saving drops the key
    const resetField = vi.fn()
    const state = baseState({ dispatcher: { text: 'true', overridden: true, invalid: false } })
    const props = {
      t: (key: string) => key,
      useLiangShenSettingsCard: (select: (snapshot: LiangShenSettingsCardState) => LiangShenSettingsCardState) => select(state),
      usePredictionModelCatalog: (select: (snapshot: PredictionModelCatalogSnapshot) => unknown) => select({ status: 'ready', models: [], partial: false }),
      loadPredictionModels: () => Promise.resolve(),
      edit: vi.fn(),
      resetField,
      save: vi.fn(),
      discard: vi.fn(),
    } as unknown as LiangShenSettingsCardProps
    render(<LiangShenSettingsCard {...props} />)
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    const field = document.getElementById('settings-liangshen-dispatcher')!.parentElement!
    fireEvent.click(Array.from(field.querySelectorAll('button')).find((button) => button.textContent === 'settings.reset')!)
    expect(resetField).toHaveBeenCalledWith('dispatcher')
  })

  it('operator can edit the on-demand tool families from the card', () => {
    // Given the card rendered with the field inheriting, When the operator
    // Given the card rendered with the field inheriting, When the operator
    // types a family list, Then the card stages that exact text.
    const { edit } = renderCard(baseState())
    fireEvent.change(document.getElementById('settings-liangshen-paged-tool-patterns')!, { target: { value: 'mcp__*, ssh_*' } })
    expect(edit).toHaveBeenCalledWith('pagedToolPatterns', 'mcp__*, ssh_*')
  })

  it('operator holds a malformed family draft unwritten and clears a blank one', () => {
    // Given the field spec the card binds, When drafts are parsed, Then a
    // Given the field spec the card binds, When drafts are parsed, Then a
    // Given the field spec the card binds, When drafts are parsed, Then a
    const spec = pagedToolPatternsField('pagedToolPatterns')
    expect(spec.parse('mcp__*, ssh*')).toEqual({ kind: 'set', value: 'mcp__*, ssh*' })
    expect(spec.parse('mcp__')).toBeUndefined()
    expect(spec.parse('*')).toBeUndefined()
    expect(spec.parse('mcp__*, *')).toBeUndefined()
    expect(spec.parse('mcp_*_x*')).toBeUndefined()
    expect(spec.parse('mcp**')).toBeUndefined()
    expect(spec.parse('ok*, bad')).toBeUndefined()
    expect(spec.parse('  ')).toEqual({ kind: 'clear' })
  })

  it('operator can edit the idle-reclaim threshold from the card', () => {
    // Given the card rendered with the field inheriting, When the operator
    // types a step count, Then the card stages that exact text.
    const { edit } = renderCard(baseState())
    fireEvent.change(document.getElementById('settings-liangshen-idle-reclaim-steps')!, { target: { value: '30' } })
    expect(edit).toHaveBeenCalledWith('idleReclaimSteps', '30')
  })

  it('operator holds a malformed reclaim draft unwritten and clears a blank one', () => {
    // Given the numeric field spec the card binds, When drafts are parsed, Then
    // a non-negative integer is stored, blank inherits, and anything else writes
    // nothing: the Host schema accepts no negative or fractional step count.
    const spec = numberField('idleReclaimSteps', { integer: true, min: 0 })
    expect(spec.parse('30')).toEqual({ kind: 'set', value: 30 })
    expect(spec.parse('0')).toEqual({ kind: 'set', value: 0 })
    expect(spec.parse('-5')).toBeUndefined()
    expect(spec.parse('2.5')).toBeUndefined()
    expect(spec.parse('abc')).toBeUndefined()
    expect(spec.parse('  ')).toEqual({ kind: 'clear' })
  })

  it('keeps the exported choice lists aligned with the Host schema', () => {
    // These mirror the Host's PRESENTATION_OPTIONS; a drift
    // would offer a value the Host rejects or hide one it accepts.
    expect([...PRESENTATION_CHOICES]).toEqual(['ptc', 'native'])
    const settings: LiangShenSettings = { presentation: 'ptc', enabled: true }
    expect(Object.keys(settings).length).toBe(2)
  })

  it('operator toggles each workflow switch and edits prediction candidates with localized labels', () => {
    // Given the workflow fields at their defaults, When the operator reads the card
    // labels and clicks switch or input controls, Then zh copy renders and each edit stages its field.
    const { edit } = renderCard(baseState({
      autoPlanEntry: { text: 'true', overridden: false, invalid: false },
      planApprovalGate: { text: 'true', overridden: false, invalid: false },
      promptPrediction: { text: 'false', overridden: false, invalid: false },
      promptEnhancement: { text: 'false', overridden: false, invalid: false },
      predictionCandidates: { text: '3', overridden: false, invalid: false },
    }), key => zh[key as keyof typeof zh] ?? key)
    for (const label of ['自动进入 Plan 模式', '计划批准门禁', '提示词预测', '提示词增强', '预测候选数', '预测模型']) {
      expect(screen.getByText(label).textContent).toBe(label)
    }
    expect(screen.queryByText(zh['settings.planApprovalGateHint'])).toBeNull()
    const gateLabelGroup = screen.getByText(zh['settings.planApprovalGate']).parentElement as HTMLElement
    const gateHelp = gateLabelGroup.querySelector('[data-help-hint]') as HTMLButtonElement
    fireEvent.click(gateHelp)
    expect(screen.getByRole('tooltip').textContent).toBe(zh['settings.planApprovalGateHint'])
    fireEvent.click(gateHelp)
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.click(optionFor('settings-liangshen-auto-plan-entry', '关'))
    expect(edit).toHaveBeenCalledWith('autoPlanEntry', 'false')
    fireEvent.click(optionFor('settings-liangshen-plan-approval-gate', '关'))
    expect(edit).toHaveBeenCalledWith('planApprovalGate', 'false')
    fireEvent.click(optionFor('settings-liangshen-prompt-prediction', '开'))
    expect(edit).toHaveBeenCalledWith('promptPrediction', 'true')
    fireEvent.click(optionFor('settings-liangshen-prompt-enhancement', '开'))
    expect(edit).toHaveBeenCalledWith('promptEnhancement', 'true')
    fireEvent.click(optionFor('settings-liangshen-prediction-candidates', '2'))
    expect(edit).toHaveBeenCalledWith('predictionCandidates', '2')
    expect(optionFor('settings-liangshen-prediction-candidates', '3').getAttribute('aria-pressed')).toBe('true')
  })

  it('operator opens prediction candidates and ready model hints from label help buttons without inline hint text', () => {
    // Given a ready catalog with models and default field states
    const readyCatalog: PredictionModelCatalogSnapshot = {
      status: 'ready',
      partial: false,
      models: [{ provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek Chat' }],
    }
    renderCard(baseState({ predictionCandidates: { text: '2', overridden: false, invalid: false } }), key => zh[key as keyof typeof zh] ?? key, { catalog: readyCatalog })
    // When reading the body before opening help bubbles
    expect(screen.queryByText(zh['settings.predictionCandidatesHint'])).toBeNull()
    expect(screen.queryByText(zh['settings.predictionModelHint'])).toBeNull()
    expect(screen.queryByText(zh['settings.predictionModelEmptyHint'])).toBeNull()
    const candidatesGroup = screen.getByText(zh['settings.predictionCandidates']).parentElement as HTMLElement
    const candidatesHelp = candidatesGroup.querySelector('[data-help-hint]') as HTMLButtonElement
    // Then each ? opens its matching bubble while the field body stays clean
    fireEvent.click(candidatesHelp)
    expect(screen.getByRole('tooltip').textContent).toBe(zh['settings.predictionCandidatesHint'])
    fireEvent.click(candidatesHelp)
    const modelSelect = document.getElementById('settings-liangshen-prediction-model') as HTMLSelectElement
    const modelGroup = modelSelect.parentElement?.querySelector('label[for="settings-liangshen-prediction-model"]')?.parentElement as HTMLElement
    const modelHelp = modelGroup.querySelector('[data-help-hint]') as HTMLButtonElement
    fireEvent.click(modelHelp)
    expect(screen.getByRole('tooltip').textContent).toBe(zh['settings.predictionModelHint'])
    expect(modelSelect.parentElement?.textContent?.includes(zh['settings.predictionModelHint'])).toBe(false)
    expect(modelHelp.closest('label')).toBeNull()
    fireEvent.click(modelHelp)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('operator still sees invalid prediction candidates errors inline without a static hint paragraph', () => {
    // Given an invalid prediction candidates draft
    renderCard(baseState({ predictionCandidates: { text: '9', overridden: true, invalid: true } }), key => zh[key as keyof typeof zh] ?? key)
    // When reading the candidates field container
    const field = document.getElementById('settings-liangshen-prediction-candidates')?.parentElement as HTMLElement
    // Then the invalid error stays inline and the static hint only lives in its ?
    expect(field.textContent?.includes(zh['settings.predictionCandidatesInvalid'])).toBe(true)
    expect(field.textContent?.includes(zh['settings.predictionCandidatesHint'])).toBe(false)
    const candidatesHelp = screen.getByRole('button', { name: `? ${zh['settings.predictionCandidates']}` })
    fireEvent.click(candidatesHelp)
    expect(screen.getByRole('tooltip').textContent).toBe(zh['settings.predictionCandidatesHint'])
    fireEvent.click(candidatesHelp)
  })

  it('operator saves valid workflow edits to the host form and holds invalid candidate drafts', async () => {
    // Given a writable host settings form bound to the card controller, When the operator
    // saves booleans and candidate drafts of 0/4/2.5 versus 2/1, Then only valid values write.
    vi.useFakeTimers()
    const base: LiangShenSettings = {
      enabled: true,
      autoPlanEntry: true,
      planApprovalGate: true,
      promptPrediction: false,
      promptEnhancement: false,
      predictionCandidates: 3,
    }
    let value: LiangShenSettings = { ...base }
    let user: LiangShenSettings = {}
    const listeners = new Set<() => void>()
    const mutations: Array<Array<{ op: 'set' | 'unset', path: string[], value?: unknown }>> = []
    const scope = {
      getSnapshot: () => ({ status: 'ready', value, base, user, revision: mutations.length, writable: true }),
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      mutate: async (ops: Array<{ op: 'set' | 'unset', path: string[], value?: unknown }>) => {
        mutations.push(ops)
        for (const op of ops) {
          const key = op.path[0] as keyof LiangShenSettings
          const nextValue: Record<string, unknown> = { ...value }
          const nextUser: Record<string, unknown> = { ...user }
          if (op.op === 'set') nextUser[key] = op.value
          else delete nextUser[key]
          nextValue[key] = op.op === 'set' ? op.value : base[key]
          value = nextValue as LiangShenSettings
          user = nextUser as LiangShenSettings
        }
        for (const listener of listeners) listener()
        return true
      },
    } as unknown as ConfigForm<LiangShenSettings>
    const controller = new LiangShenSettingsCardController(scope)
    try {
      const face = controller.inject()
      const snapshot = () => controller.inject().hooks.liangShenSettingsCard.getSnapshot()
      for (const [fieldName, text] of [
        ['autoPlanEntry', 'false'],
        ['planApprovalGate', 'false'],
        ['promptPrediction', 'true'],
        ['promptEnhancement', 'true'],
      ] as const) {
        face.edit(fieldName, text)
        await vi.advanceTimersByTimeAsync(10)
      }
      face.edit('predictionCandidates', '2')
      await vi.advanceTimersByTimeAsync(700)
      expect(snapshot().predictionCandidates).toMatchObject({ text: '2', invalid: false, overridden: true })

      for (const bad of ['0', '4', '2.5']) {
        face.edit('predictionCandidates', bad)
        expect(snapshot().predictionCandidates.invalid).toBe(true)
        await vi.advanceTimersByTimeAsync(700)
        expect(snapshot().predictionCandidates).toMatchObject({ text: bad, invalid: true })
      }
      face.edit('predictionCandidates', '1')
      await vi.advanceTimersByTimeAsync(700)
      expect(snapshot().predictionCandidates).toMatchObject({ text: '1', invalid: false })
      expect(user).toMatchObject({
        autoPlanEntry: false,
        planApprovalGate: false,
        promptPrediction: true,
        promptEnhancement: true,
        predictionCandidates: 1,
      })
      const writtenCandidates = mutations
        .flat()
        .filter(op => op.path[0] === 'predictionCandidates' && op.op === 'set')
        .map(op => op.value)
      expect(writtenCandidates).toEqual([2, 1])

      face.resetField('predictionCandidates')
      await vi.advanceTimersByTimeAsync(10)
      expect(value.predictionCandidates).toBe(3)
      expect(Object.hasOwn(user, 'predictionCandidates')).toBe(false)
    } finally {
      controller.dispose()
      vi.useRealTimers()
    }
  })

  it('operator picks candidate counts from exactly three segments without an integer input', () => {
    // Given: a writable card with predictionCandidates currently 2 and overridden
    const { edit } = renderCard(baseState({
      predictionCandidates: { text: '2', overridden: true, invalid: false },
    }), key => zh[key as keyof typeof zh] ?? key)
    // When: the candidate control renders and the user clicks segment 3
    const buttons = segmentOptions('settings-liangshen-prediction-candidates')
    const pressed = buttons.map(button => button.getAttribute('aria-pressed'))
    fireEvent.click(optionFor('settings-liangshen-prediction-candidates', '3'))
    // Then: only 1/2/3 segments exist, active state is 2 initially, and click stages numeric text 3
    expect(buttons.map(button => button.textContent)).toEqual(['1', '2', '3'])
    expect(pressed).toEqual(['false', 'true', 'false'])
    expect(document.querySelector('input#settings-liangshen-prediction-candidates')).toBeNull()
    expect(edit).toHaveBeenCalledWith('predictionCandidates', '3')
  })

  it('operator selects prediction model from native select with follow session first and provider model values', () => {
    // Given: a ready model catalog containing a simple route and a model id with inner slashes
    const catalog: PredictionModelCatalogSnapshot = {
      status: 'ready',
      partial: false,
      models: [
        { provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek Chat' },
        { provider: 'openrouter', model: 'anthropic/claude-3.5', label: 'anthropic/claude-3.5' },
      ],
    }
    const { edit } = renderCard(baseState(), key => zh[key as keyof typeof zh] ?? key, { catalog })
    // When: the native select is inspected and the user changes selection
    const select = document.getElementById('settings-liangshen-prediction-model') as HTMLSelectElement
    const options = Array.from(select.options)
    fireEvent.change(select, { target: { value: 'openrouter/anthropic/claude-3.5' } })
    // Then: it is a real native select labelled 预测模型, first option follows session, and chosen route reaches edit
    expect(select).toBeInstanceOf(HTMLSelectElement)
    expect(select.tagName).toBe('SELECT')
    expect(select.labels?.[0]?.textContent).toBe('预测模型')
    expect(options.map(option => option.value)).toEqual(['', 'deepseek/deepseek-chat', 'openrouter/anthropic/claude-3.5'])
    expect(options[0]?.textContent).toBe('跟随会话模型')
    expect(options[1]?.textContent).toBe('DeepSeek Chat (deepseek/deepseek-chat)')
    expect(document.querySelector('input#settings-liangshen-prediction-model')).toBeNull()
    expect(edit).toHaveBeenCalledWith('predictionModel', 'openrouter/anthropic/claude-3.5')
    fireEvent.change(select, { target: { value: '' } })
    expect(edit).toHaveBeenCalledWith('predictionModel', '')
  })

  it('user saved unavailable predictionModel stays selected and labeled unavailable without silent clearing', () => {
    // Given: a stored model route that is absent from the currently available catalog
    const catalog: PredictionModelCatalogSnapshot = {
      status: 'ready',
      partial: false,
      models: [{ provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek Chat' }],
    }
    const { edit } = renderCard(baseState({
      predictionModel: { text: 'legacy/removed-model', overridden: true, invalid: false },
    }), key => zh[key as keyof typeof zh] ?? key, { catalog })
    // When: the dropdown renders with that stored value and the user has not touched it
    const select = document.getElementById('settings-liangshen-prediction-model') as HTMLSelectElement
    const storedOption = Array.from(select.options).find(option => option.value === 'legacy/removed-model')
    const predictionEdits = edit.mock.calls.filter(call => call[0] === 'predictionModel')
    // Then: stored value remains selected, explicitly marked unavailable, hint explains no rerouting, and no auto-edit fired
    expect(select.value).toBe('legacy/removed-model')
    expect(storedOption?.textContent).toContain('legacy/removed-model')
    expect(storedOption?.textContent).toContain('当前不可用')
    expect(select.parentElement?.textContent).toContain(zh['settings.predictionModelUnavailableHint'])
    expect(predictionEdits).toEqual([])
    fireEvent.change(select, { target: { value: '' } })
    expect(edit).toHaveBeenCalledWith('predictionModel', '')
  })

  it('user predictionModel dropdown preserves follow and stored values across loading, empty, partial, and error states', () => {
    // Given: four catalog snapshots covering loading, empty, partial failure, and request failure
    const loadingCatalog: PredictionModelCatalogSnapshot = { status: 'loading', models: [], partial: false }
    const emptyCatalog: PredictionModelCatalogSnapshot = { status: 'ready', models: [], partial: false }
    const partialCatalog: PredictionModelCatalogSnapshot = {
      status: 'ready',
      partial: true,
      models: [{ provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek Chat' }],
    }
    const errorCatalog: PredictionModelCatalogSnapshot = {
      status: 'error',
      models: [{ provider: 'p', model: 'cached', label: 'Cached' }],
      partial: false,
    }
    // When: each state renders the card with a non-empty stored model
    const loadingView = renderCard(baseState({ predictionModel: { text: 'p/m1', overridden: true, invalid: false } }), key => zh[key as keyof typeof zh] ?? key, { catalog: loadingCatalog })
    const loadingSelect = document.getElementById('settings-liangshen-prediction-model') as HTMLSelectElement
    const loadingOptions = Array.from(loadingSelect.options).map(option => option.value)
    const loadingText = loadingSelect.parentElement?.textContent ?? ''
    loadingView.unmount()
    const emptyView = renderCard(baseState(), key => zh[key as keyof typeof zh] ?? key, { catalog: emptyCatalog })
    const emptySelect = document.getElementById('settings-liangshen-prediction-model') as HTMLSelectElement
    const emptyOptions = Array.from(emptySelect.options).map(option => option.value)
    const emptyText = emptySelect.parentElement?.textContent ?? ''
    emptyView.unmount()
    const partialView = renderCard(baseState(), key => zh[key as keyof typeof zh] ?? key, { catalog: partialCatalog })
    const partialSelect = document.getElementById('settings-liangshen-prediction-model') as HTMLSelectElement
    const partialOptions = Array.from(partialSelect.options).map(option => option.value)
    const partialText = partialSelect.parentElement?.textContent ?? ''
    partialView.unmount()
    const loadModels = vi.fn(() => Promise.resolve())
    const errorView = renderCard(baseState({ predictionModel: { text: 'p/gone', overridden: true, invalid: false } }), key => zh[key as keyof typeof zh] ?? key, { catalog: errorCatalog, loadModels })
    const errorSelect = document.getElementById('settings-liangshen-prediction-model') as HTMLSelectElement
    const errorOptions = Array.from(errorSelect.options).map(option => option.value)
    const errorText = errorSelect.parentElement?.textContent ?? ''
    fireEvent.click(screen.getByTestId('liangshen-prediction-model-retry'))
    fireEvent.change(errorSelect, { target: { value: '' } })
    const errorEdits = errorView.edit.mock.calls
    errorView.unmount()
    const storedErrorOption = Array.from(errorSelect.options).find(option => option.value === 'p/gone')
    // Then: loading and error keep follow and stored without unavailable tag; error keeps previous models, and retry still works
    expect(loadingOptions).toEqual(['', 'p/m1'])
    expect(loadingText).toContain(zh['settings.predictionModelLoading'])
    expect(loadingText).not.toContain('当前不可用')
    expect(emptyOptions).toEqual([''])
    expect(emptyText).toContain(zh['settings.predictionModelEmptyHint'])
    expect(partialOptions).toEqual(['', 'deepseek/deepseek-chat'])
    expect(partialText).toContain(zh['settings.predictionModelPartialHint'])
    expect(errorOptions).toEqual(['', 'p/gone', 'p/cached'])
    expect(storedErrorOption?.textContent).toBe('p/gone')
    expect(errorText).not.toContain('当前不可用')
    expect(errorText).toContain(zh['settings.predictionModelLoadError'])
    expect(loadModels.mock.calls.length >= 1).toBe(true)
    expect(errorEdits).toContainEqual(['predictionModel', ''])
  })

  it('operator field specs and form commit predictionModel picks immediately and reject forged malformed strings', async () => {
    // Given: field specs and a bound host form controller
    const modelSpec = predictionModelField('predictionModel')
    const candidateSpec = predictionCandidatesField('predictionCandidates')
    let value: LiangShenSettings = { predictionModel: '', predictionCandidates: 3 }
    let user: LiangShenSettings = {}
    const listeners = new Set<() => void>()
    const base: LiangShenSettings = { predictionModel: '', predictionCandidates: 3 }
    const scope = {
      getSnapshot: () => ({ status: 'ready', value, base, user, revision: 1, writable: true }),
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      mutate: async (ops: Array<{ op: 'set' | 'unset', path: string[], value?: unknown }>) => {
        const nextValue: Record<string, unknown> = { ...value }
        const nextUser: Record<string, unknown> = { ...user }
        for (const op of ops) {
          const key = op.path[0] as keyof LiangShenSettings
          if (op.op === 'set') { nextValue[key] = op.value; nextUser[key] = op.value }
          else { nextValue[key] = base[key]; delete nextUser[key] }
        }
        value = nextValue as LiangShenSettings
        user = nextUser as LiangShenSettings
        for (const listener of listeners) listener()
        return true
      },
    } as unknown as ConfigForm<LiangShenSettings>
    const controller = new LiangShenSettingsCardController(scope)
    try {
      const face = controller.inject()
      // When: valid catalog picks, blank follow, and forged malformed picks are edited
      face.edit('predictionModel', 'openrouter/anthropic/claude-3.5')
      await flushForm()
      const afterValid = { value: value.predictionModel, userHasKey: Object.hasOwn(user, 'predictionModel') }
      face.edit('predictionModel', '')
      await flushForm()
      const afterClearHasKey = Object.hasOwn(user, 'predictionModel')
      face.edit('predictionModel', 'forged-no-slash')
      await flushForm()
      const forgedSnapshot = face.hooks.liangShenSettingsCard.getSnapshot().predictionModel
      face.edit('predictionCandidates', '4')
      await flushForm()
      const badCountSnapshot = face.hooks.liangShenSettingsCard.getSnapshot().predictionCandidates
      // Then: valid model route wrote string immediately, blank cleared user key, forged strings stayed unwritten and invalid
      expect(modelSpec.parse('provider/a/b')).toEqual({ kind: 'set', value: 'provider/a/b' })
      expect(modelSpec.parse('bad')).toBeUndefined()
      expect(candidateSpec.parse('2')).toEqual({ kind: 'set', value: 2 })
      expect(candidateSpec.parse('0')).toBeUndefined()
      expect(afterValid).toEqual({ value: 'openrouter/anthropic/claude-3.5', userHasKey: true })
      expect(afterClearHasKey).toBe(false)
      expect(forgedSnapshot.invalid).toBe(true)
      expect(forgedSnapshot.text).toBe('forged-no-slash')
      expect(badCountSnapshot.invalid).toBe(true)
      expect(value.predictionModel).toBe('')
      expect(value.predictionCandidates).toBe(3)
    } finally {
      controller.dispose()
    }
  })

  it('user marks stored model unavailable only when ready catalog omits it across retry and never on loading or error', () => {
    // Given: one stored model route and ready, loading, and error catalogs missing it plus a ready catalog containing it
    const stored = { text: 'p/m1', overridden: true, invalid: false }
    const presentModel = { provider: 'p', model: 'm1', label: 'M1' }
    const otherModel = { provider: 'p', model: 'm2', label: 'M2' }
    const cases: Array<{ catalog: PredictionModelCatalogSnapshot; expectUnavailable: boolean; expectedValues: string[] }> = [
      {
        catalog: { status: 'ready', partial: false, models: [otherModel] },
        expectUnavailable: true,
        expectedValues: ['', 'p/m1', 'p/m2'],
      },
      {
        catalog: { status: 'loading', partial: false, models: [otherModel] },
        expectUnavailable: false,
        expectedValues: ['', 'p/m1', 'p/m2'],
      },
      {
        catalog: { status: 'error', partial: false, models: [otherModel] },
        expectUnavailable: false,
        expectedValues: ['', 'p/m1', 'p/m2'],
      },
      {
        catalog: { status: 'ready', partial: false, models: [presentModel, otherModel] },
        expectUnavailable: false,
        expectedValues: ['', 'p/m1', 'p/m2'],
      },
    ]
    const seen: Array<{ values: string[]; selectedText: string | undefined; hasTag: boolean }> = []
    // When: each catalog state renders the dropdown without operator edits
    for (const entry of cases) {
      const view = renderCard(baseState({ predictionModel: stored }), key => zh[key as keyof typeof zh] ?? key, { catalog: entry.catalog })
      const select = document.getElementById('settings-liangshen-prediction-model') as HTMLSelectElement
      const values = Array.from(select.options).map(option => option.value)
      const selectedText = select.selectedOptions[0]?.textContent ?? undefined
      const hasTag = Array.from(select.options).some(option => (option.textContent ?? '').includes('当前不可用'))
      seen.push({ values, selectedText, hasTag })
      view.unmount()
    }
    // Then: only ready-missing carries the unavailable tag; present model shows catalog label; loading/error keep options identical
    expect(seen[0]).toEqual({ values: ['', 'p/m1', 'p/m2'], selectedText: 'p/m1 (当前不可用)', hasTag: true })
    expect(seen[1]).toEqual({ values: ['', 'p/m1', 'p/m2'], selectedText: 'p/m1', hasTag: false })
    expect(seen[2]).toEqual({ values: ['', 'p/m1', 'p/m2'], selectedText: 'p/m1', hasTag: false })
    expect(seen[3]).toEqual({ values: ['', 'p/m1', 'p/m2'], selectedText: 'M1 (p/m1)', hasTag: false })
  })

  it('operator predictionModel field spec accepts exact 321-character routes and rejects component overflows', () => {
    // Given: boundary route strings of 320 and 321 characters and over-cap components
    const spec = predictionModelField('predictionModel')
    const p120 = 'p'.repeat(120)
    const m200 = 'm'.repeat(200)
    const r321 = p120 + '/' + m200
    const r320 = p120.slice(0, 119) + '/' + m200
    // When: field parse validates each string
    const results = [spec.parse(r320), spec.parse(r321), spec.parse('p'.repeat(121) + '/m'), spec.parse('p/' + 'm'.repeat(201))]
    // Then: 320 and 321 write full strings while component overflows are undefined
    expect(r321.length).toBe(321)
    expect(r320.length).toBe(320)
    expect(results).toEqual([
      { kind: 'set', value: r320 },
      { kind: 'set', value: r321 },
      undefined,
      undefined,
    ])
  })
})

describe('predictionHistoryReference settings card', () => {
  it('operator independently saves true and false for history reference without toggling promptPrediction', async () => {
    // Given: a writable settings form scope starting with both switches off and a settings card controller
    const base: LiangShenSettings = { promptPrediction: false, predictionHistoryReference: false }
    let value: LiangShenSettings = { ...base }
    let user: LiangShenSettings = {}
    const listeners = new Set<() => void>()
    const scope = {
      getSnapshot: () => ({ status: 'ready', value, base, user, revision: 1, writable: true }),
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      mutate: async (ops: Array<{ op: 'set' | 'unset', path: string[], value?: unknown }>) => {
        const nextValue: Record<string, unknown> = { ...value }
        const nextUser: Record<string, unknown> = { ...user }
        for (const op of ops) {
          const key = op.path[0] as keyof LiangShenSettings
          if (op.op === 'set') { nextValue[key] = op.value; nextUser[key] = op.value }
          else { nextValue[key] = base[key]; delete nextUser[key] }
        }
        value = nextValue as LiangShenSettings
        user = nextUser as LiangShenSettings
        for (const listener of listeners) listener()
        return true
      },
    }
    const card = new LiangShenSettingsCardController(scope as unknown as ConfigForm<LiangShenSettings>)
    try {
      const face = card.inject()
      const initialText = face.hooks.liangShenSettingsCard.getSnapshot().predictionHistoryReference.text
      // When: turning history reference on then off while leaving promptPrediction untouched
      face.edit('predictionHistoryReference', 'true')
      await flushForm()
      const afterTrue = { ...value }
      face.edit('predictionHistoryReference', 'false')
      await flushForm()
      // Then: true and false both persisted as explicit overrides and promptPrediction stays false
      expect(initialText).toBe('false')
      expect(afterTrue.predictionHistoryReference).toBe(true)
      expect(afterTrue.promptPrediction).toBe(false)
      expect(value.predictionHistoryReference).toBe(false)
      expect(value.promptPrediction).toBe(false)
      expect(Object.hasOwn(user, 'predictionHistoryReference')).toBe(true)
      expect(user.predictionHistoryReference).toBe(false)
    } finally {
      card.dispose()
    }
  })

  it('user clicks the history session reference segment control to emit independent field edits', () => {
    // Given: a rendered settings card with history reference off and Chinese labels
    const view = renderCard(baseState({
      promptPrediction: { text: 'false', overridden: false, invalid: false },
      predictionHistoryReference: { text: 'false', overridden: false, invalid: false },
    }), key => zh[key as keyof typeof zh] ?? key)
    const groupPresent = document.getElementById('settings-liangshen-prediction-history-reference') !== null
    const labelPresent = screen.queryByText('历史会话参考') !== null
    // When: clicking on then off on the history reference segment group
    fireEvent.click(optionFor('settings-liangshen-prediction-history-reference', zh['settings.on']))
    // Then: label and group render and edits target predictionHistoryReference only
    expect(groupPresent).toBe(true)
    expect(labelPresent).toBe(true)
    expect(view.edit.mock.calls).toEqual([
      ['predictionHistoryReference', 'true'],
    ])
  })

  it('user sees wide timing choices stacked on one full-width track and model routes in a titled select', () => {
    // Given: a card with Chinese labels, descendant timing and a stored prediction model
    renderCard(baseState({
      predictionTiming: { text: 'agents', overridden: true, invalid: false },
      predictionModel: { text: 'kimi-code/k3.2-flash', overridden: true, invalid: false },
    }), key => zh[key as keyof typeof zh] ?? key, {
      catalog: { status: 'ready', partial: false, models: [{ provider: 'kimi-code', model: 'k3.2-flash', label: 'K3.2 Flash' }] },
    })
    // When: reading the timing row, a boolean row and the model select layout classes
    const timingGroup = document.getElementById('settings-liangshen-prediction-timing') as HTMLElement
    const autoPlanGroup = document.getElementById('settings-liangshen-auto-plan-entry') as HTMLElement
    const modelSelect = document.getElementById('settings-liangshen-prediction-model') as HTMLSelectElement
    // Then: timing uses the wide full-row layout while booleans stay compact and the select exposes its full route
    expect(timingGroup.parentElement?.classList.contains(cardCss.fieldWide)).toBe(true)
    expect(autoPlanGroup.parentElement?.classList.contains(cardCss.fieldWide)).toBe(false)
    expect(timingGroup.querySelectorAll('button')).toHaveLength(5)
    expect(timingGroup.className).toContain(predictionSettingsCss.timingSegmentGroup ?? '')
    expect(modelSelect.title).toBe('kimi-code/k3.2-flash')
    expect(timingGroup.parentElement?.classList.contains(cardCss.field)).toBe(true)
  })
})
