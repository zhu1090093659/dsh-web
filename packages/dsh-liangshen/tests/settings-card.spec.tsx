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
})
