import { act, type ReactNode } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BooleanField,
  ChoiceField,
  PluginSettingsCard,
  ValueField,
  shouldStackSegmentOptions,
  type FieldProps,
} from '../client/settings/PluginSettingsCard.tsx'
import css from '../client/settings/settings-card.module.css'
import type { CardShell } from '../client/settings/settings-form.ts'

// React requires this flag for synchronous act() flushing in this test environment.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Mirrors --settings-card-motion on the card root. */
const BODY_MOTION_MS = 180

const copy = {
  'settings.collapse': 'Collapse',
  'settings.expand': 'Expand',
  'settings.notExposed': 'This deployment does not serve these settings',
  'settings.readOnly': 'This document is read-only',
  'settings.saveFailed': 'The write was refused',
  'plugin.title': 'Pet settings',
  'plugin.description': 'How the pet behaves',
} as const

type Key = keyof typeof copy

function t(key: Key): string {
  return copy[key]
}

function shell(overrides: Partial<CardShell> = {}): CardShell {
  return {
    available: true,
    exposed: true,
    writable: true,
    dirty: false,
    invalid: false,
    saving: false,
    failed: false,
    ...overrides,
  }
}

function row(overrides: Partial<FieldProps> = {}): FieldProps {
  return {
    id: 'settings-pet-size',
    label: 'Size',
    hint: 'Cells across',
    text: '',
    overridden: false,
    invalid: false,
    overriddenLabel: 'Overridden',
    resetLabel: 'Reset',
    invalidLabel: 'Enter a whole number',
    disabled: false,
    onEdit: () => {},
    onReset: () => {},
    ...overrides,
  }
}

interface CardSetup {
  state?: Partial<CardShell>
  defaultOpen?: boolean
  renderChildrenWhenNotExposed?: boolean
  hideNotExposedNotice?: boolean
  children?: ReactNode
}

function renderCard(setup: CardSetup = {}) {
  const saves: string[] = []
  const discards: string[] = []
  const view = render(
    <PluginSettingsCard<Key>
      t={t}
      titleKey="plugin.title"
      descriptionKey="plugin.description"
      state={shell(setup.state)}
      onSave={() => { saves.push('save') }}
      onDiscard={() => { discards.push('discard') }}
      defaultOpen={setup.defaultOpen}
      renderChildrenWhenNotExposed={setup.renderChildrenWhenNotExposed}
      hideNotExposedNotice={setup.hideNotExposedNotice}
    >
      {setup.children ?? null}
    </PluginSettingsCard>,
  )
  return { ...view, saves, discards }
}

function bodyPhase(container: HTMLElement): string | null {
  return container.querySelector('[data-state]')?.getAttribute('data-state') ?? null
}

function settleMotion(): void {
  act(() => { vi.advanceTimersByTime(BODY_MOTION_MS) })
}

function advance(ms: number): void {
  act(() => { vi.advanceTimersByTime(ms) })
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('plugin settings card chrome', () => {
  it('user sees nothing where the plugin settings card would be while its namespace is unavailable', () => {
    const { container } = renderCard({ state: { available: false }, children: <ValueField {...row()} /> })

    expect(container.innerHTML).toBe('')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('user reading the header finds the plugin named and its settings explained', () => {
    renderCard()

    const header = screen.getByRole('button', { name: `Collapse: ${copy['plugin.title']}` })

    expect(header.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByTitle(copy['plugin.description']).textContent).toBe(copy['plugin.description'])
  })

  it('user collapsing and reopening the card hides and restores its fields', () => {
    const { container } = renderCard({ children: <ValueField {...row()} /> })
    expect(screen.getByLabelText('Size').tagName).toBe('INPUT')

    fireEvent.click(screen.getByRole('button', { name: `Collapse: ${copy['plugin.title']}` }))
    settleMotion()

    const closed = screen.getByRole('button', { name: `Expand: ${copy['plugin.title']}` })
    expect(closed.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('input')).toBeNull()
    expect(bodyPhase(container)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: `Expand: ${copy['plugin.title']}` }))

    expect(screen.getByLabelText('Size').tagName).toBe('INPUT')
    settleMotion()
    expect(bodyPhase(container)).toBe('shown')
  })

  it('user opening a card that arrives collapsed gets its fields and a settling disclosure', () => {
    const { container } = renderCard({ defaultOpen: false, children: <ValueField {...row()} /> })
    const header = screen.getByRole('button', { name: `Expand: ${copy['plugin.title']}` })
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('input')).toBeNull()

    fireEvent.click(header)

    expect(screen.getByLabelText('Size').tagName).toBe('INPUT')
    expect(bodyPhase(container)).toBe('entering')
    settleMotion()
    expect(bodyPhase(container)).toBe('shown')
  })

  it('user editing a card sees each label with its help button and control, opening hints on demand', () => {
    renderCard({
      children: (
        <>
          <ValueField {...row({ text: '8' })} />
          <BooleanField
            {...row({ id: 'settings-pet-enabled', label: 'Enabled', hint: 'Turn the pet on', text: 'true' })}
            inheritLabel="Inherit"
            onLabel="On"
            offLabel="Off"
          />
          <ChoiceField
            {...row({ id: 'settings-pet-mode', label: 'Mode', hint: 'Fast or slow', text: 'fast' })}
            inheritLabel="Inherit"
            presentation="segment"
            choices={[{ value: 'fast', label: 'Fast' }, { value: 'slow', label: 'Slow' }]}
          />
        </>
      ),
    })

    const size = screen.getByLabelText('Size') as HTMLInputElement
    expect(size.value).toBe('8')
    expect(screen.queryByText('Cells across')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '? Size' }))
    expect(screen.getByRole('tooltip').textContent).toBe('Cells across')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()

    expect(screen.getByRole('group', { name: 'Enabled' }).querySelectorAll('button')).toHaveLength(3)
    expect(screen.getByRole('button', { name: 'On' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'Off' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.queryByText('Turn the pet on')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '? Enabled' }))
    expect(screen.getByRole('tooltip').textContent).toBe('Turn the pet on')
    fireEvent.keyDown(document, { key: 'Escape' })

    expect(screen.getByRole('group', { name: 'Mode' }).querySelectorAll('button')).toHaveLength(3)
    expect(screen.getByRole('button', { name: 'Fast' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'Slow' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.queryByText('Fast or slow')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '? Mode' }))
    expect(screen.getByRole('tooltip').textContent).toBe('Fast or slow')
  })

  it('user entering an invalid draft still sees the inline error while the explanation stays behind the help button', () => {
    renderCard({ children: <ValueField {...row({ invalid: true, hintTitle: 'Whole cells between 1 and 64' })} /> })

    expect(screen.getByText('Enter a whole number').className).toBe(css.invalid)
    expect(screen.queryByText('Cells across')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '? Size' }))
    expect(screen.getByRole('tooltip').textContent).toBe('Whole cells between 1 and 64')
  })

  it('user on a read-only document sees why above rows that keep label, hint and control', () => {
    renderCard({ state: { writable: false }, children: <ValueField {...row({ text: '8', disabled: true })} /> })

    expect(screen.getByRole('status').textContent).toBe(copy['settings.readOnly'])
    const size = screen.getByLabelText('Size') as HTMLInputElement
    expect(size.value).toBe('8')
    expect(size.disabled).toBe(true)
    expect(screen.queryByText('Cells across')).toBeNull()
    expect(screen.getByRole('button', { name: '? Size' }).tagName).toBe('BUTTON')
  })

  it('user on a deployment that does not serve the namespace sees the explanation instead', () => {
    const { container } = renderCard({ state: { exposed: false }, children: <ValueField {...row({ text: '8' })} /> })

    const header = screen.getByRole('button', { name: `Collapse: ${copy['plugin.title']}` })
    expect(header.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('status').textContent).toBe(copy['settings.notExposed'])
    expect(container.querySelector('input')).toBeNull()
  })

  it('user on a deployment that does not serve the namespace gets the rows and the explanation together', () => {
    renderCard({
      state: { exposed: false },
      renderChildrenWhenNotExposed: true,
      children: <ValueField {...row({ text: '8' })} />,
    })

    expect((screen.getByLabelText('Size') as HTMLInputElement).value).toBe('8')
    expect(screen.queryByText('Cells across')).toBeNull()
    expect(screen.getByRole('button', { name: '? Size' }).tagName).toBe('BUTTON')
    expect(screen.getByRole('status').textContent).toBe(copy['settings.notExposed'])
  })

  it('user whose card renders the rows anyway sees the notice hidden when the card hides it', () => {
    renderCard({
      state: { exposed: false },
      renderChildrenWhenNotExposed: true,
      hideNotExposedNotice: true,
      children: <ValueField {...row({ text: '8' })} />,
    })

    expect((screen.getByLabelText('Size') as HTMLInputElement).value).toBe('8')
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('user pressing a segmented option has that pick reported in the same press', () => {
    const picks: string[] = []
    const { saves } = renderCard({
      children: (
        <BooleanField
          {...row({
            id: 'settings-pet-enabled',
            label: 'Enabled',
            hint: 'Turn the pet on',
            onEdit: (text) => { picks.push(text) },
          })}
          inheritLabel="Inherit"
          onLabel="On"
          offLabel="Off"
        />
      ),
    })

    fireEvent.click(screen.getByRole('button', { name: 'Off' }))

    expect(picks).toEqual(['false'])
    expect(saves).toEqual([])
  })

  it('user typing into a field sees nothing written until the field is left', () => {
    const drafts: string[] = []
    const { saves } = renderCard({ children: <ValueField {...row({ onEdit: (text) => { drafts.push(text) } })} /> })
    const size = screen.getByLabelText('Size') as HTMLInputElement

    fireEvent.change(size, { target: { value: '64' } })

    expect(drafts).toEqual(['64'])
    expect(saves).toEqual([])
    advance(5000)
    expect(saves).toEqual([])

    act(() => { size.focus() })
    act(() => { size.blur() })

    expect(saves).toEqual(['save'])
  })

  it('user pressing Escape in a typed field discards once and writes nothing', () => {
    const { saves, discards } = renderCard({ children: <ValueField {...row()} /> })
    const size = screen.getByLabelText('Size') as HTMLInputElement
    act(() => { size.focus() })

    fireEvent.keyDown(size, { key: 'Escape' })

    expect(discards).toEqual(['discard'])
    expect(saves).toEqual([])
    expect(document.activeElement).not.toBe(size)
  })

  it('user pressing Enter in a typed field writes once and leaves the field', () => {
    const { saves, discards } = renderCard({ children: <ValueField {...row({ text: '8' })} /> })
    const size = screen.getByLabelText('Size') as HTMLInputElement
    act(() => { size.focus() })

    fireEvent.keyDown(size, { key: 'Enter' })

    expect(saves).toEqual(['save'])
    expect(discards).toEqual([])
    expect(document.activeElement).not.toBe(size)
  })

  it('user whose write the Host refused sees the failure line with the Host reason', () => {
    renderCard({ state: { failed: true, failedReason: 'denied by the schema' } })

    expect(screen.getByRole('status').textContent).toBe(`${copy['settings.saveFailed']} - denied by the schema`)
  })

  it('user whose refused write carried no reason sees the failure line without a suffix', () => {
    renderCard({ state: { failed: true } })

    expect(screen.getByRole('status').textContent).toBe(copy['settings.saveFailed'])
  })

  it('wide timing segments take a full-width row while three short segments stay beside the label', () => {
    const { container } = renderCard({
      children: (
        <>
          <ChoiceField
            {...row({ id: 'settings-timing', label: 'Timing' })}
            inheritLabel="Inherit"
            presentation="segment"
            choices={[
              { value: 'turn', label: 'Every turn' },
              { value: 'agents', label: 'All sub-agents done' },
              { value: 'manual', label: 'Manual' },
            ]}
          />
          <BooleanField
            {...row({ id: 'settings-flag', label: 'Flag' })}
            inheritLabel="Inherit"
            onLabel="On"
            offLabel="Off"
          />
        </>
      ),
    })

    const timing = container.querySelector('[role="group"][aria-label="Timing"]') as HTMLElement
    const flag = container.querySelector('[role="group"][aria-label="Flag"]') as HTMLElement
    expect(timing.parentElement?.classList.contains(css.fieldWide)).toBe(true)
    expect(timing.querySelectorAll('button')).toHaveLength(4)
    expect(flag.parentElement?.classList.contains(css.fieldWide)).toBe(false)
    expect(shouldStackSegmentOptions([{ label: '继承' }, { label: '开' }, { label: '关' }])).toBe(false)
    expect(shouldStackSegmentOptions([{ label: 'a' }, { label: 'b' }, { label: 'c' }, { label: 'd' }])).toBe(true)
    expect(shouldStackSegmentOptions([{ label: '跟随会话默认模型' }, { label: '使用自定义专用模型' }, { label: '继承' }])).toBe(true)
  })

  it('plain numeric inputs take the compact width while slider-backed and text inputs keep the wide field width', () => {
    const { container } = renderCard({
      children: (
        <>
          <ValueField {...row({ id: 'plain-number', text: '0' })} numeric />
          <ValueField {...row({ id: 'slider-number', text: '5' })} numeric range={{ min: 0, max: 10, step: 1 }} />
          <ValueField {...row({ id: 'pattern', text: 'browser_*' })} />
        </>
      ),
    })

    const plain = container.querySelector('#plain-number') as HTMLInputElement
    const slider = container.querySelector('#slider-number') as HTMLInputElement
    const pattern = container.querySelector('#pattern') as HTMLInputElement
    expect(plain.classList.contains(css.inputNumeric)).toBe(true)
    expect(slider.classList.contains(css.inputNumeric)).toBe(false)
    expect(pattern.classList.contains(css.inputNumeric)).toBe(false)
  })

  it('a select trigger exposes its full option label on hover for truncated routes', () => {
    const longLabel = 'K3.2 Flash (kimi-code/k3.2-flash)'
    renderCard({
      children: (
        <ChoiceField
          {...row({ text: 'k3', label: 'Model' })}
          inheritLabel="Inherit"
          choices={[{ value: 'k3', label: longLabel }]}
        />
      ),
    })

    expect(screen.getByTitle(longLabel).textContent).toBe(longLabel)
  })
})
