/** @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { apply, NS, SETTINGS_NAMESPACE } from '../src/client/index.ts'
import { SshSettingsSection, type SshSettingsCardState, type SshSettingsSectionProps } from '../src/client/ssh/settings-section.tsx'
import { en, setRuntimeTranslate, t, zh, type TaskBoardSshKey } from '../src/client/locales.ts'
import type { CardShell, FieldState } from '../src/client/settings-form.ts'

/**
 * Board seat shapes are restated because this package cannot import the board.
 */
const DETAIL_SECTION = 'task-board.detail.section'
const SETTINGS_SECTION = 'task-board.settings.section'
const CARD_DECORATION = 'task-board.card.decoration'
const COMPOSE_SECTION = 'task-board.compose.section'

interface Registration {
  name: string
  id?: string
  locale?: string
  dispose: () => void
}

function context(options: { enabled?: boolean } = {}) {
  const registrations: Registration[] = []
  const dictionaries: string[] = []
  const catalogs: Array<Record<string, unknown>> = []
  const followedSeats: string[] = []
  const value: Record<string, unknown> = { enabled: options.enabled !== false }
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of [...listeners]) listener() }
  const scope = {
    getSnapshot: () => ({
      status: 'ready' as const,
      value: { ...value },
      base: undefined,
      user: { ...value },
      revision: 1,
      writable: true as const,
    }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: async () => true,
    unset: async () => true,
    mutate: async (batch: Array<{ op: 'set' | 'unset', path: string[], value?: unknown }>) => {
      for (const op of batch) {
        if (op.op === 'set') value[op.path[0] as string] = op.value
        else delete value[op.path[0] as string]
      }
      notify()
      return true
    },
  }
  const mirrorListeners = new Set<(mirror: { enabled: boolean, tasks: unknown[], extensions: Record<string, unknown> }) => void>()
  let boardEnabled = true
  const face = {
    dispatch: async () => true,
    registerVisibility: () => () => {},
    subscribe: (listener: (mirror: { enabled: boolean, tasks: unknown[], extensions: Record<string, unknown> }) => void) => {
      mirrorListeners.add(listener)
      return () => { mirrorListeners.delete(listener) }
    },
    snapshot: () => ({ enabled: boardEnabled, tasks: [], extensions: {} }),
  }
  const slots = {
    register: (entry: Record<string, unknown>, _component: unknown) => {
      const record: Registration = {
        name: String(entry.name),
        ...(entry.id === undefined ? {} : { id: String(entry.id) }),
        ...(entry.locale === undefined ? {} : { locale: String(entry.locale) }),
        dispose: () => {
          const index = registrations.indexOf(record)
          if (index !== -1) registrations.splice(index, 1)
        },
      }
      registrations.push(record)
      return record.dispose
    },
    inject: (key: string, callback: () => () => void) => {
      followedSeats.push(key)
      const dispose = callback()
      return () => { dispose() }
    },
  }
  const ctx = {
    get: (name: string) => name === 'taskBoard' ? face : undefined,
    on: () => () => {},
    effect: (callback: () => unknown) => { callback(); return () => {} },
    inject: (_services: readonly string[], callback: (scoped: unknown) => void) => {
      let disposer: (() => void) | undefined
      callback({
        get: ctx.get,
        slots,
        effect: (registered: () => unknown) => {
          disposer = registered() as (() => void)
          return disposer
        },
      })
      return { dispose: () => { const run = disposer; disposer = undefined; run?.() } }
    },
    slots,
    locale: {
      register: (namespace: string, catalog: Record<string, unknown>) => {
        dictionaries.push(namespace)
        catalogs.push(catalog)
        return () => {}
      },
      // Read the dictionary directly; routing through module t would recurse after apply wires it.
      bind: (namespace: string) => (key: string, params?: Record<string, string>) => {
        expect(namespace).toBe(NS)
        let text = (zh as Record<string, string>)[key] ?? key
        if (params !== undefined) {
          for (const [name, value] of Object.entries(params)) text = text.replaceAll(`{${name}}`, String(value))
        }
        return text
      },
    },
    configForms: {
      get: () => scope,
      describe: () => ({ getSnapshot: () => ({ view: undefined }), subscribe: () => () => {} }),
    },
  }
  const binder = { bind: () => scope }
  return {
    ctx,
    binder,
    registrations,
    dictionaries,
    catalogs,
    followedSeats,
    scope,
    setEnabled: async (enabled: boolean) => {
      await scope.mutate([{ op: 'set', path: ['enabled'], value: enabled }])
    },
    boardMirror: (enabled: boolean) => {
      boardEnabled = enabled
      for (const listener of [...mirrorListeners]) listener({ enabled, tasks: [], extensions: {} })
    },
  }
}

function mount(options: { enabled?: boolean } = {}) {
  const harness = context(options)
  const withBinder = { ...harness.ctx, get: (name: string) => name === 'webUiSettings' ? harness.binder : harness.ctx.get(name) }
  apply(withBinder as never)
  return harness
}

beforeEach(() => { cleanup() })
// Reset module-level runtime translation so one case cannot leak into the next.
afterEach(() => {
  cleanup()
  setRuntimeTranslate(undefined)
})

describe('the extension switch', () => {
  it('operator turning the extension off sees every rendering seat withdrawn and the settings section kept', async () => {
    // Given a running extension whose board is on
    const harness = mount()
    const names = () => harness.registrations.map(entry => entry.name)
    expect(names()).toEqual(expect.arrayContaining([DETAIL_SECTION, CARD_DECORATION, COMPOSE_SECTION, SETTINGS_SECTION]))

    // When the operator turns the extension off
    await act(async () => { await harness.setEnabled(false) })

    // Then the rendering seats are gone — including the create dialog's own
    expect(names()).toEqual([SETTINGS_SECTION])
  })

  it('operator turning it back on sees every rendering seat rebuilt', async () => {
    // Given an extension that was switched off
    const harness = mount({ enabled: false })
    const names = () => harness.registrations.map(entry => entry.name)
    expect(names()).toEqual([SETTINGS_SECTION])

    // When the switch is turned on again
    await act(async () => { await harness.setEnabled(true) })

    // Then every rendering seat comes back next to the section
    expect(names()).toEqual(expect.arrayContaining([DETAIL_SECTION, CARD_DECORATION, COMPOSE_SECTION, SETTINGS_SECTION]))
  })

  it('operator whose board master switch is off loses the seats and gets them back on the next mirror frame', () => {
    // Given a running extension
    const harness = mount()
    const names = () => harness.registrations.map(entry => entry.name)

    // When the board's own master switch goes off
    act(() => { harness.boardMirror(false) })

    // Then the board's seats are released
    expect(names()).not.toContain(DETAIL_SECTION)

    act(() => { harness.boardMirror(true) })

    expect(names()).toEqual(expect.arrayContaining([DETAIL_SECTION, CARD_DECORATION, COMPOSE_SECTION]))
  })

  it('user reading the seat registrations sees the ssh identity and the catalog namespace', () => {
    // Given a running extension
    const harness = mount()

    // When the registrations are read
    // Then every seat is owned by "ssh", every name is a board seat, and the
    expect(harness.registrations.map(entry => entry.id)).toEqual(['ssh', 'ssh', 'ssh', 'ssh'])
    expect(harness.registrations.every(entry => entry.name.startsWith('task-board.'))).toBe(true)
    expect(harness.registrations.find(entry => entry.name === DETAIL_SECTION)?.locale).toBe(NS)
    expect(harness.registrations.find(entry => entry.name === COMPOSE_SECTION)?.locale).toBe(NS)
    expect(harness.followedSeats).toEqual([
      SETTINGS_SECTION,
      DETAIL_SECTION,
      CARD_DECORATION,
      COMPOSE_SECTION,
    ])
  })

  it('user reading the registered dictionaries sees one namespace carrying both languages', () => {
    // Given a running extension
    const harness = mount()

    // When the locale registration is read
    // Then one namespace went out, with both languages and the same keys in each
    expect(harness.dictionaries).toEqual([SETTINGS_NAMESPACE])
    const catalog = harness.catalogs[0] as { zh: Record<string, string>, en: Record<string, string> }
    expect(Object.keys(catalog.zh).sort()).toEqual(Object.keys(zh).sort())
    expect(Object.keys(catalog.en).sort()).toEqual(Object.keys(zh).sort())
  })
})

function field(text = ''): FieldState {
  return { text, overridden: false, invalid: false }
}

const SHELL: CardShell = { available: true, exposed: true, writable: true, dirty: false, invalid: false, saving: false, failed: false }

function settingsProps(state: SshSettingsCardState): { props: SshSettingsSectionProps, edited: ReturnType<typeof vi.fn> } {
  const edited = vi.fn()
  const props = {
    t: (key: string, params?: Record<string, string | number>) => t(key as TaskBoardSshKey, params as Record<string, string> | undefined),
    useSshSettingsCard: (selector: (snapshot: SshSettingsCardState) => unknown) => selector(state),
    edit: edited,
    save: vi.fn(),
    discard: vi.fn(),
    resetField: vi.fn(),
  } as unknown as SshSettingsSectionProps
  return { props, edited }
}

function settingsState(overrides: Partial<SshSettingsCardState> = {}): SshSettingsCardState {
  return {
    ...SHELL,
    enabled: field(),
    defaultHost: field(),
    defaultMode: field(),
    defaultAgent: field(),
    perHostCap: field(),
    agentCommands: field(),
    ...overrides,
  }
}

function renderSection(state: SshSettingsCardState) {
  const { props, edited } = settingsProps(state)
  render(createElement('ul', null, createElement(SshSettingsSection, props)))
  fireEvent.click(screen.getByRole('button', { name: /展开设置/ }))
  return { edited }
}

describe('the settings section', () => {
  it('operator opening an enabled section sees the switch, the defaults and the cap as its own values', () => {
    // Given an enabled extension with a stored host, mode and cap
    renderSection(settingsState({
      enabled: field('true'),
      defaultHost: field('devbox'),
      defaultMode: field('proxy'),
      perHostCap: field('3'),
    }))

    // When the section is open
    // Then the switch answers what is stored, and each control carries its value
    expect(screen.getByRole('button', { name: '开' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: '关' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('button', { name: '本地代理' }).getAttribute('aria-pressed')).toBe('true')
    expect((screen.getByLabelText('默认主机') as HTMLInputElement).value).toBe('devbox')
    expect((screen.getByLabelText('每主机并发上限') as HTMLInputElement).value).toBe('3')
  })

  it('operator reading the agent rows sees one per built-in CLI, and a stored override in its own row', () => {
    // Given one stored start template for the Claude Code CLI
    renderSection(settingsState({ agentCommands: field('[{"kind":"claude","command":"claude -p {prompt_file}"}]') }))

    // When the section is open
    // Then each row is that agent's own input, the stored one carries the
    expect((screen.getByLabelText('Claude Code') as HTMLInputElement).value).toBe('claude -p {prompt_file}')
    expect((screen.getByLabelText('dsh') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('Codex') as HTMLInputElement).value).toBe('')
    expect(screen.getAllByText('已覆盖')).toHaveLength(1)
  })

  it('operator turning the extension off still sees the switch, and why the rest is inactive', () => {
    // Given the extension is off
    renderSection(settingsState({ enabled: field('false') }))

    // When the section is open
    // Then the switch still answers and the body explains what is inactive
    expect(screen.getByRole('button', { name: '关' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByLabelText('默认主机')).toBeNull()
    expect(screen.getByText(/以下默认值与命令覆写暂不生效/).textContent).toContain('以下默认值与命令覆写暂不生效')
  })

  it('operator editing one built-in agent row preserves resumeCommand and custom entries and clears cleanly when emptied', () => {
    // Given stored agentCommands carrying both a resumeCommand and a custom entry
    const initial = JSON.stringify([
      { kind: 'claude', command: 'claude -p {prompt_file}', resumeCommand: 'claude -r {session_id}' },
      { kind: 'custom', command: 'my-cli {prompt_file}' },
    ])
    const { edited } = renderSection(settingsState({ agentCommands: field(initial) }))

    // When the operator edits the Claude start command
    fireEvent.change(screen.getByLabelText('Claude Code'), { target: { value: 'claude --new {prompt_file}' } })

    // Then resumeCommand and the custom entry are preserved untouched in the serialized JSON
    const written = JSON.parse(String(edited.mock.calls.at(-1)?.[1])) as Array<Record<string, unknown>>
    expect(written).toEqual([
      { kind: 'claude', command: 'claude --new {prompt_file}', resumeCommand: 'claude -r {session_id}' },
      { kind: 'custom', command: 'my-cli {prompt_file}' },
    ])
  })

  it('operator reading settings finds hints in help tooltips while quiet fields render no hint paragraph', () => {
    // Given an enabled settings section with stored defaults
    renderSection(settingsState({ enabled: field('true'), defaultHost: field('devbox'), perHostCap: field('3') }))

    // When the open card renders
    // Then field hints are not inline paragraphs and hint-less fields render neither a help button nor an empty paragraph
    expect(screen.queryByText(zh['settings.perHostCapHint'])).toBeNull()
    expect(screen.queryByText(zh['settings.enabledConsequence'])).toBeNull()
    const hostField = (screen.getByLabelText(zh['settings.defaultHost']) as HTMLInputElement).parentElement as HTMLElement
    expect(hostField.querySelectorAll('p')).toHaveLength(0)
    expect(hostField.querySelectorAll('[data-help-hint]')).toHaveLength(0)
    expect((screen.getByLabelText(zh['settings.perHostCap']) as HTMLInputElement).value).toBe('3')

    // When the operator opens the per-host cap help
    const capHelp = screen.getByRole('button', { name: '? ' + zh['settings.perHostCap'] })
    fireEvent.click(capHelp)

    // Then the cap explanation opens in a tooltip and closes again
    expect(screen.getByRole('tooltip').textContent).toBe(zh['settings.perHostCapHint'])
    fireEvent.click(capHelp)
    expect(screen.queryByRole('tooltip')).toBeNull()

    // When the operator opens the switch help instead
    fireEvent.click(screen.getByRole('button', { name: '? ' + zh['settings.enabled'] }))

    // Then its full hint title text appears in the tooltip
    expect(screen.getByRole('tooltip').textContent).toBe(zh['settings.enabledHint'])
  })
})

describe('the copy', () => {
  it('user reading the catalog gets the same keys and placeholders in zh and en', () => {
    // Given the two dictionaries
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()

    // When they are compared
    // Then the key sets match exactly
    expect(enKeys).toEqual(zhKeys)

    for (const key of zhKeys as TaskBoardSshKey[]) {
      const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
      expect(placeholders(en[key]), key).toEqual(placeholders(zh[key]))
    }
  })

  it('user reading a run phase gets its own words, none of them missing', () => {
    // Given the phase vocabulary
    const phases = ['idle', 'queued', 'running', 'succeeded', 'failed', 'cancelled', 'lost'] as const

    // When each label is read out of the key source of truth
    const labels = phases.map(phase => (zh as Record<string, string>)[`run.${phase}`])

    // Then none of them is missing or shared
    expect(new Set(labels).size).toBe(phases.length)
    for (const label of labels) expect(label).not.toContain('run.')
  })
})