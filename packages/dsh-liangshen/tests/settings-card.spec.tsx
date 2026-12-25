/** @vitest-environment jsdom */


import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import type {} from '../src/client/index.ts'
import {
  PRESENTATION_CHOICES,
  LiangShenSettingsCard,
  LiangShenSettingsCardController,
  pagedToolPatternsField,
  type LiangShenSettingsCardProps,
  type LiangShenSettingsCardState,
  type LiangShenSettings,
} from '../src/client/LiangShenSettingsCard.tsx'
import { numberField, type FieldState } from '../src/client/settings-form.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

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
    autoEnterPlanMode: field,
    planApprovalGuard: field,
    planApprovalThreshold: field,
    pagedToolPatterns: field,
    idleReclaimSteps: field,
    ...overrides,
  }
}

function renderCard(state: LiangShenSettingsCardState) {
  const edit = vi.fn()
  const props = {
    t: (key: string) => key,
    useLiangShenSettingsCard: (select: (snapshot: LiangShenSettingsCardState) => LiangShenSettingsCardState) => select(state),
    edit,
    resetField: vi.fn(),
    save: vi.fn(),
    discard: vi.fn(),
  } as unknown as LiangShenSettingsCardProps
  render(<LiangShenSettingsCard {...props} />)
  fireEvent.click(screen.getByRole('button', { expanded: false }))
  return { edit }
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
      'settings-liangshen-auto-enter-plan-mode',
      'settings-liangshen-plan-approval-guard',
      'settings-liangshen-plan-approval-threshold',
      'settings-liangshen-paged-tool-patterns',
      'settings-liangshen-idle-reclaim-steps',
    ]) {
      expect(document.getElementById(id), id).not.toBeNull()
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
      expect(face.hooks.liangShenSettingsCard).toBeDefined()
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

  it('operator sees the plan fields between dispatcher and the paged tool settings', () => {
    // Given the settings card mounted with its default field state
    renderCard(baseState())
    // When the operator reads the field order from dispatcher through idle reclaim
    const orderedIds = [
      'settings-liangshen-dispatcher',
      'settings-liangshen-auto-enter-plan-mode',
      'settings-liangshen-plan-approval-guard',
      'settings-liangshen-plan-approval-threshold',
      'settings-liangshen-paged-tool-patterns',
      'settings-liangshen-idle-reclaim-steps',
    ]
    const nodes = orderedIds.map(id => document.getElementById(id) as HTMLElement)
    // Then every plan field renders in place ahead of the paged tool settings
    for (const node of nodes) expect(node).toBeInstanceOf(HTMLElement)
    for (let index = 0; index < nodes.length - 1; index += 1) {
      expect(nodes[index]!.compareDocumentPosition(nodes[index + 1]!), orderedIds[index]).toBeGreaterThan(0)
    }
  })

  it('operator edits the plan switches and threshold through the card controls', () => {
    // Given the plan switches and threshold rendered at their inherit state
    const { edit } = renderCard(baseState())
    // When the operator turns the switches off and types a threshold
    fireEvent.click(optionFor('settings-liangshen-auto-enter-plan-mode', 'settings.off'))
    fireEvent.click(optionFor('settings-liangshen-plan-approval-guard', 'settings.off'))
    fireEvent.change(document.getElementById('settings-liangshen-plan-approval-threshold')!, { target: { value: '0.25' } })
    // Then each control stages its own field name and draft text
    expect(edit.mock.calls.map(call => call[0])).toEqual(['autoEnterPlanMode', 'planApprovalGuard', 'planApprovalThreshold'])
    expect(edit).toHaveBeenNthCalledWith(1, 'autoEnterPlanMode', 'false')
    expect(edit).toHaveBeenNthCalledWith(2, 'planApprovalGuard', 'false')
    expect(edit).toHaveBeenNthCalledWith(3, 'planApprovalThreshold', '0.25')
  })

  it('operator sees invalid threshold feedback and resets an overridden plan switch', () => {
    // Given an overridden auto-enter switch and an invalid threshold draft
    const resetField = vi.fn()
    const state = baseState({
      autoEnterPlanMode: { text: 'false', overridden: true, invalid: false },
      planApprovalThreshold: { text: '0.91', overridden: false, invalid: true },
    })
    const props = {
      t: (key: string) => key,
      useLiangShenSettingsCard: (select: (snapshot: LiangShenSettingsCardState) => LiangShenSettingsCardState) => select(state),
      edit: vi.fn(),
      resetField,
      save: vi.fn(),
      discard: vi.fn(),
    } as unknown as LiangShenSettingsCardProps
    render(<LiangShenSettingsCard {...props} />)
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    // When the operator reads the threshold error and resets the switch
    const input = document.getElementById('settings-liangshen-plan-approval-threshold') as HTMLInputElement
    const autoGroup = document.getElementById('settings-liangshen-auto-enter-plan-mode')!.parentElement!
    fireEvent.click(Array.from(autoGroup.querySelectorAll('button')).find(button => button.textContent === 'settings.reset')!)
    // Then the range error shows beside the draft and reset targets autoEnterPlanMode
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.value).toBe('0.91')
    expect(screen.getByText('settings.planApprovalThresholdInvalid').textContent).toBe('settings.planApprovalThresholdInvalid')
    expect(resetField.mock.calls.map(call => call[0])).toEqual(['autoEnterPlanMode'])
  })

  it('operator cannot edit the plan fields while settings are read-only', () => {
    // Given a read-only settings document
    renderCard(baseState({ writable: false }))
    // When the operator inspects the plan controls
    const threshold = document.getElementById('settings-liangshen-plan-approval-threshold') as HTMLInputElement
    // Then every plan control is disabled
    expect(segmentOptions('settings-liangshen-auto-enter-plan-mode').every(option => option.disabled)).toBe(true)
    expect(segmentOptions('settings-liangshen-plan-approval-guard').every(option => option.disabled)).toBe(true)
    expect(threshold.disabled).toBe(true)
  })

  it('operator writes boolean plan picks and resets an override to inherit', async () => {
    vi.useFakeTimers()
    // Given stored false overrides on both plan switches
    const { scope, user, batches } = planForm({ autoEnterPlanMode: false, planApprovalGuard: false })
    const controller = new LiangShenSettingsCardController(scope)
    const face = controller.inject()
    try {
      // When the operator turns auto-enter on and resets the guard override
      face.edit('autoEnterPlanMode', 'true')
      face.resetField('planApprovalGuard')
      await vi.advanceTimersByTimeAsync(0)
      // Then auto-enter stores boolean true while the guard returns to default true
      expect(batches).toEqual([
        [{ op: 'set', path: ['autoEnterPlanMode'], value: true }],
        [{ op: 'unset', path: ['planApprovalGuard'] }],
      ])
      expect(user.autoEnterPlanMode).toBe(true)
      expect(Object.hasOwn(user, 'planApprovalGuard')).toBe(false)
      expect(face.hooks.liangShenSettingsCard.getSnapshot().autoEnterPlanMode).toEqual({ text: 'true', overridden: true, invalid: false })
      expect(face.hooks.liangShenSettingsCard.getSnapshot().planApprovalGuard).toEqual({ text: 'true', overridden: false, invalid: false })
    } finally {
      controller.dispose()
    }
  })

  it('operator saves a valid typed threshold draft explicitly without a second write', async () => {
    vi.useFakeTimers()
    // Given a threshold field inheriting the composition default 0.5
    const { scope, user, batches } = planForm()
    const controller = new LiangShenSettingsCardController(scope)
    const face = controller.inject()
    try {
      // When the operator types 0.7 and saves before the typing pause ends
      face.edit('planApprovalThreshold', '0.7')
      expect(face.hooks.liangShenSettingsCard.getSnapshot().dirty).toBe(true)
      face.save()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(600)
      // Then the number 0.7 lands once and the field settles clean and overridden
      expect(batches).toEqual([[{ op: 'set', path: ['planApprovalThreshold'], value: 0.7 }]])
      expect(user.planApprovalThreshold).toBe(0.7)
      expect(face.hooks.liangShenSettingsCard.getSnapshot().planApprovalThreshold).toEqual({ text: '0.7', overridden: true, invalid: false })
      expect(face.hooks.liangShenSettingsCard.getSnapshot().dirty).toBe(false)
    } finally {
      controller.dispose()
    }
  })

  it('operator discards an unsaved threshold draft back to the stored value', async () => {
    vi.useFakeTimers()
    // Given a stored threshold override of 0.8
    const { scope, user, batches } = planForm({ planApprovalThreshold: 0.8 })
    const controller = new LiangShenSettingsCardController(scope)
    const face = controller.inject()
    try {
      // When the operator types a different draft and discards before saving
      face.edit('planApprovalThreshold', '0.2')
      face.discard()
      await vi.advanceTimersByTimeAsync(600)
      // Then nothing is written and the stored 0.8 stays in effect
      expect(batches).toEqual([])
      expect(user.planApprovalThreshold).toBe(0.8)
      expect(face.hooks.liangShenSettingsCard.getSnapshot().planApprovalThreshold).toEqual({ text: '0.8', overridden: true, invalid: false })
      expect(face.hooks.liangShenSettingsCard.getSnapshot().dirty).toBe(false)
    } finally {
      controller.dispose()
    }
  })

  it('operator clears a stored threshold with a blank draft to inherit again', async () => {
    vi.useFakeTimers()
    // Given a stored threshold override of 0.8 over the 0.5 composition default
    const { scope, user, batches } = planForm({ planApprovalThreshold: 0.8 })
    const controller = new LiangShenSettingsCardController(scope)
    const face = controller.inject()
    try {
      // When the operator blanks the threshold and lets the pause flush
      face.edit('planApprovalThreshold', '   ')
      await vi.advanceTimersByTimeAsync(600)
      // Then the user-layer key is unset and the field inherits 0.5 again
      expect(batches).toEqual([[{ op: 'unset', path: ['planApprovalThreshold'] }]])
      expect(Object.hasOwn(user, 'planApprovalThreshold')).toBe(false)
      expect(face.hooks.liangShenSettingsCard.getSnapshot().planApprovalThreshold).toEqual({ text: '0.5', overridden: false, invalid: false })
    } finally {
      controller.dispose()
    }
  })

  it('operator accepts threshold boundaries 0.1, 0.5 and 0.9 as numbers', async () => {
    vi.useFakeTimers()
    // Given a threshold field inheriting the composition default 0.5
    const { scope, user, batches } = planForm()
    const controller = new LiangShenSettingsCardController(scope)
    const face = controller.inject()
    try {
      // When the operator enters each accepted boundary value in turn
      // Then each draft is written as a number and settles valid
      for (const input of ['0.1', '0.5', '0.9']) {
        face.edit('planApprovalThreshold', input)
        await vi.advanceTimersByTimeAsync(600)
        expect(user.planApprovalThreshold, input).toBe(Number(input))
        expect(batches.at(-1), input).toEqual([{ op: 'set', path: ['planApprovalThreshold'], value: Number(input) }])
        expect(face.hooks.liangShenSettingsCard.getSnapshot().planApprovalThreshold, input).toEqual({ text: input, overridden: true, invalid: false })
      }
    } finally {
      controller.dispose()
    }
  })

  it('operator rejects out-of-range NaN and Infinity threshold drafts without saving', async () => {
    vi.useFakeTimers()
    // Given a threshold field inheriting the composition default 0.5
    const { scope, user, batches } = planForm()
    const controller = new LiangShenSettingsCardController(scope)
    const face = controller.inject()
    try {
      // When the operator enters drafts outside 0.1 to 0.9 or non-finite values
      // Then every draft stays visible and invalid while nothing is written
      for (const input of ['0', '0.09', '0.91', '1', 'NaN', 'Infinity']) {
        face.edit('planApprovalThreshold', input)
        await vi.advanceTimersByTimeAsync(600)
        expect(face.hooks.liangShenSettingsCard.getSnapshot().planApprovalThreshold, input).toEqual({ text: input, overridden: false, invalid: true })
        expect(face.hooks.liangShenSettingsCard.getSnapshot().invalid, input).toBe(true)
        expect(batches, input).toEqual([])
        expect(Object.hasOwn(user, 'planApprovalThreshold'), input).toBe(false)
      }
      // And discarding clears the invalid state back to the inherited value
      face.discard()
      expect(face.hooks.liangShenSettingsCard.getSnapshot().planApprovalThreshold).toEqual({ text: '0.5', overridden: false, invalid: false })
      expect(face.hooks.liangShenSettingsCard.getSnapshot().invalid).toBe(false)
    } finally {
      controller.dispose()
    }
  })
})

function planForm(userInitial: Record<string, unknown> = {}, baseOverrides: Record<string, unknown> = {}) {
  const base = {
    autoEnterPlanMode: true,
    planApprovalGuard: true,
    planApprovalThreshold: 0.5,
    ...baseOverrides,
  }
  const user: Record<string, unknown> = { ...userInitial }
  const listeners = new Set<() => void>()
  const batches: Array<Array<{ op: 'set' | 'unset'; path: string[]; value?: unknown }>> = []
  let revision = 0
  const scope = {
    getSnapshot: () => ({
      status: 'ready' as const,
      value: { ...base, ...user },
      base,
      user: { ...user },
      revision,
      writable: true,
    }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: async () => true,
    unset: async () => true,
    mutate: async (batch: Array<{ op: 'set' | 'unset'; path: string[]; value?: unknown }>) => {
      batches.push(batch)
      for (const op of batch) {
        const key = op.path[0]!
        if (op.op === 'set') user[key] = op.value
        else delete user[key]
      }
      revision += 1
      for (const listener of [...listeners]) listener()
      return true
    },
  }
  return {
    scope: scope as unknown as ConstructorParameters<typeof LiangShenSettingsCardController>[0],
    user,
    batches,
  }
}
