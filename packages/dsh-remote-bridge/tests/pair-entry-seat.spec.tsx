/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement, type ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  PAIR_ENTRY_ID, PAIR_ENTRY_ORDER, PAIR_ENTRY_SLOT, registerPairEntrySeat,
} from '../src/client/pair-entry-seat.tsx'
import { PairEntry } from '../src/client/PairEntry.tsx'
import type { PairTokenOutcome } from '../src/client/pair-token.ts'
import { en, zh, type RemoteBridgeKey } from '../src/client/locales.ts'

const css = readFileSync(resolve(process.cwd(), 'src/client/panel.module.css'), 'utf8')
const seatSource = readFileSync(resolve(process.cwd(), 'src/client/pair-entry-seat.tsx'), 'utf8')

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(escaped + '\\s*\\{([^}]*)\\}').exec(css)
  return match?.[1] ?? ''
}

const translate = (lang: 'zh' | 'en'): PropsLocale<'remote-bridge'>['t'] =>
  ((key: string, params?: Record<string, unknown>): string => {
    let text: string = (lang === 'zh' ? zh : en)[key as RemoteBridgeKey] ?? String(key)
    for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll('{' + name + '}', String(value))
    return text
  }) as PropsLocale<'remote-bridge'>['t']

function makeDeps() {
  const pairingUrl = 'wss://relay.example.com/ios/v1?token=seat-token-1'
  const read = async (): Promise<PairTokenOutcome> => ({
    kind: 'ok',
    token: 'seat-token-1',
    expiresAt: 4_102_444_800_000,
    origin: 'https://relay.example.com',
    originSource: 'realtime',
    pairingUrl,
  })
  const copy = async (): Promise<boolean> => true
  return { deps: { read, copy }, pairingUrl }
}

interface SlotHarness {
  ctx: ClientContext
  injectedKeys: string[]
  registrations: Array<{
    options: Record<string, unknown> & { name: string; inject?: () => Record<string, unknown> }
    component: unknown
  }>
  declareSlot: (name: string) => void
  disposeAll: () => void
  slotDisposedCount: () => number
}

function makeSlotHarness(options: { initiallyDeclared?: boolean } = {}): SlotHarness {
  const declared = new Set<string>(options.initiallyDeclared === false ? [] : [PAIR_ENTRY_SLOT])
  const injectedKeys: string[] = []
  const registrations: SlotHarness['registrations'] = []
  const waiters = new Map<string, Array<() => (() => void) | void>>()
  const activeDisposers = new Map<string, Array<() => void>>()
  let slotDisposed = 0

  const runCallback = (key: string, callback: () => (() => void) | void): (() => void) => {
    const result = callback()
    const dispose = typeof result === 'function' ? result : () => {}
    const list = activeDisposers.get(key) ?? []
    list.push(dispose)
    activeDisposers.set(key, list)
    return dispose
  }

  const ctx = {
    slots: {
      inject(key: string, callback: () => (() => void) | void) {
        injectedKeys.push(key)
        const list = waiters.get(key) ?? []
        list.push(callback)
        waiters.set(key, list)
        let stopped = false
        let activeDispose: (() => void) | undefined
        if (declared.has(key)) activeDispose = runCallback(key, callback)
        return () => {
          if (stopped) return
          stopped = true
          activeDispose?.()
        }
      },
      register(options: Record<string, unknown> & { name: string; inject?: () => Record<string, unknown> }, component: unknown) {
        registrations.push({ options, component })
        return () => { slotDisposed += 1 }
      },
    },
  } as unknown as ClientContext

  return {
    ctx,
    injectedKeys,
    registrations,
    declareSlot(name: string) {
      declared.add(name)
      for (const callback of waiters.get(name) ?? []) runCallback(name, callback)
      waiters.delete(name)
    },
    disposeAll() {
      for (const list of activeDisposers.values()) for (const dispose of list) dispose()
      activeDisposers.clear()
    },
    slotDisposedCount: () => slotDisposed,
  }
}

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

describe('pair entry native sidebar.footer.action seat', () => {
  it('operator registers PairEntry into the native sidebar.footer.action list slot with inject deps', () => {
    // Given a shell whose sidebar.footer.action declaration is already live
    const harness = makeSlotHarness()
    const { deps } = makeDeps()

    // When the pair entry seat registers
    registerPairEntrySeat(harness.ctx, deps)

    // Then it injects on sidebar.footer.action and registers one list entry with native id/order/locale and inject deps
    const entry = harness.registrations[0]
    expect(harness.injectedKeys).toEqual([PAIR_ENTRY_SLOT])
    expect(harness.registrations).toHaveLength(1)
    expect(entry?.options.name).toBe(PAIR_ENTRY_SLOT)
    expect(entry?.options.id).toBe(PAIR_ENTRY_ID)
    expect(entry?.options.order).toBe(PAIR_ENTRY_ORDER)
    expect(entry?.options.locale).toBe('remote-bridge')
    expect(entry?.component).toBe(PairEntry)
    expect(entry?.options.inject?.()).toEqual({ read: deps.read, copy: deps.copy })
    expect(document.body.children).toHaveLength(0)
  })

  it('operator waits for the slot declaration through slots.inject and disposes the active registration on unload', () => {
    // Given a shell whose sidebar.footer.action declaration is not mounted yet
    const harness = makeSlotHarness({ initiallyDeclared: false })
    const { deps } = makeDeps()

    // When registerPairEntrySeat runs before the slot is declared
    registerPairEntrySeat(harness.ctx, deps)

    // Then no registration is attempted while the declaration is missing
    expect(harness.registrations).toHaveLength(0)

    // When the declaration arrives and later unloads
    harness.declareSlot(PAIR_ENTRY_SLOT)
    const beforeDispose = harness.registrations.length
    harness.disposeAll()

    // Then the slot component registered once on declaration and its disposer ran on unload
    expect(beforeDispose).toBe(1)
    expect(harness.slotDisposedCount()).toBe(1)
  })

  it('user opens the live pairing QR modal from the wide slot component and loses it on unmount', async () => {
    // Given the slot registration produced by registerPairEntrySeat
    const harness = makeSlotHarness()
    const { deps, pairingUrl } = makeDeps()
    registerPairEntrySeat(harness.ctx, deps)
    const entry = harness.registrations[0]
    if (entry === undefined) throw new Error('expected pair entry slot registration')
    const Component = entry.component as typeof PairEntry
    const face = entry.options.inject?.() as Pick<ComponentProps<typeof PairEntry>, 'read' | 'copy'>

    // When the slot host renders the component with wide owner state
    const view = render(createElement(Component, { ...face, wide: true, t: translate('zh') }))
    const trigger = screen.getByRole('button', { name: zh['entry.label'] })

    // Then the trigger carries semantic attributes and clicking opens the QR modal with the pairing link
    expect(trigger.getAttribute('data-dsh-plugin')).toBe('remote-bridge')
    expect(trigger.getAttribute('data-dsh-part')).toBe('entry')
    expect(trigger.getAttribute('data-wide')).toBe('wide')
    await act(async () => { fireEvent.click(trigger) })
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-part="qr"]')?.getAttribute('data-dsh-qr-value')).toBe(pairingUrl)
    })
    expect(document.querySelector('[data-dsh-part="panel"]')?.textContent ?? '').not.toContain('seat-token-1')

    // When the slot entry unmounts
    view.unmount()
    // Then both the trigger and its modal leave the document
    expect(screen.queryByRole('button', { name: zh['entry.label'] })).toBeNull()
    expect(document.querySelector('[data-dsh-part="panel"]')).toBeNull()
  })

  it('user gets a labeled rail icon in collapsed width and follows locale changes through the t seat', () => {
    // Given the registered slot component rendered with wide=false and Chinese locale
    const harness = makeSlotHarness()
    const { deps } = makeDeps()
    registerPairEntrySeat(harness.ctx, deps)
    const entry = harness.registrations[0]
    if (entry === undefined) throw new Error('expected pair entry slot registration')
    const Component = entry.component as typeof PairEntry
    const face = entry.options.inject?.() as Pick<ComponentProps<typeof PairEntry>, 'read' | 'copy'>

    // When rendered in rail mode and the host supplies an English translator on rerender
    const view = render(createElement(Component, { ...face, wide: false, t: translate('zh') }))
    const railTrigger = screen.getByRole('button', { name: zh['entry.label'] })
    expect(railTrigger.getAttribute('data-wide')).toBe('rail')
    expect(railTrigger.getAttribute('title')).toBe(zh['entry.label'])
    expect(railTrigger.getAttribute('aria-expanded')).toBe('false')

    view.rerender(createElement(Component, { ...face, wide: false, t: translate('en') }))

    // Then the accessible name and title switch to English with one button and no open dialog
    expect(screen.getByRole('button', { name: en['entry.label'] }).getAttribute('title')).toBe(en['entry.label'])
    expect(screen.getAllByRole('button')).toHaveLength(1)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('operator keeps the trigger circular without host CSS-hash or imperative DOM mount debt', () => {
    // Given the package stylesheet and seat module source
    const base = ruleBody('.trigger')
    const wide = ruleBody(".trigger[data-wide='wide']")
    const legacySeat = ruleBody('.seat')

    // When the rules and seat implementation are inspected
    // Then the circular 36px trigger geometry is intact and host class / DOM root mounting hooks are gone
    expect(base).toContain('width: var(--pair-seat)')
    expect(base).toContain('flex: none')
    expect(base).toContain('border-radius: 50%')
    expect(base).toContain('corner-shape: round')
    expect(wide).toContain('margin-inline-start: auto')
    expect(legacySeat).toBe('')
    expect(css).not.toContain(':has(')
    expect(css).not.toContain('footArea')
    expect(css).not.toContain('triggerRow')
    expect(seatSource).not.toContain('querySelector')
    expect(seatSource).not.toContain('createRoot')
    expect(seatSource).not.toContain('subscribeBodyInvalidations')
  })
})
