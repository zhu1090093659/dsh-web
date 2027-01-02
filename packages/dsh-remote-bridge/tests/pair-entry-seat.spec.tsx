/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isPairSeatMounted, mountPairEntrySeat, PAIR_SEAT_SELECTOR, PairEntryFallback, type PairSeatLocale,
} from '../src/client/pair-entry-seat.tsx'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PairTokenOutcome } from '../src/client/pair-token.ts'
import { en, zh, type RemoteBridgeKey } from '../src/client/locales.ts'

const css = readFileSync(resolve(process.cwd(), 'src/client/panel.module.css'), 'utf8')

function makeLocale(initialLang: 'zh' | 'en' = 'zh') {
  let lang = initialLang
  const listeners = new Set<() => void>()
  const locale: PairSeatLocale = {
    bind: () => (key: string) => (lang === 'zh' ? zh[key as RemoteBridgeKey] : en[key as RemoteBridgeKey]) ?? key,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const t = ((key: string, params?: Record<string, unknown>): string => {
    let text: string = (lang === 'zh' ? zh : en)[key as RemoteBridgeKey] ?? key
    for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll('{' + name + '}', String(value))
    return text
  }) as PropsLocale<'remote-bridge'>['t']
  return {
    locale,
    t,
    setLang(next: 'zh' | 'en') {
      lang = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

interface ShellOptions {
  collapsed?: boolean
  launcherSlot?: boolean
}

function makeShell(options: ShellOptions = {}) {
  document.body.innerHTML = ''
  const frame = document.createElement('div')
  frame.setAttribute('data-dsh-frame', '')
  if (options.collapsed === true) frame.setAttribute('data-sidebar-collapsed', 'true')
  const foot = document.createElement('div')
  const actions = document.createElement('div')
  const footerSlot = document.createElement('div')
  footerSlot.setAttribute('data-slot', 'sidebar.footer.action')
  footerSlot.style.display = 'contents'
  actions.append(footerSlot)
  const settingsArea = document.createElement('div')
  const settingsSlot = document.createElement('div')
  settingsSlot.setAttribute('data-slot', 'sidebar.settings')
  settingsSlot.style.display = 'contents'
  const triggerRow = document.createElement('div')
  const accountRoot = document.createElement('div')
  const accountButton = document.createElement('button')
  accountButton.setAttribute('data-collapsed', options.collapsed === true ? 'true' : 'false')
  accountButton.setAttribute('aria-haspopup', 'menu')
  accountButton.textContent = '已登录 DeepSeek'
  accountRoot.append(accountButton)
  if (options.launcherSlot !== false) {
    const launcherSlot = document.createElement('div')
    launcherSlot.setAttribute('data-slot', 'settings.launcher')
    launcherSlot.style.display = 'contents'
    launcherSlot.append(accountRoot)
    triggerRow.append(launcherSlot)
  } else {
    triggerRow.append(accountRoot)
  }
  settingsSlot.append(triggerRow)
  settingsArea.append(settingsSlot)
  foot.append(actions, settingsArea)
  frame.append(foot)
  document.body.append(frame)
  return { frame, foot, actions, footerSlot, settingsArea, settingsSlot, triggerRow, accountButton }
}

function makeOptions(lang: 'zh' | 'en' = 'zh') {
  const loc = makeLocale(lang)
  let invalidations: () => void = () => {}
  let unsubs = 0
  const read = async (): Promise<PairTokenOutcome> => ({
    kind: 'ok',
    token: 'seat-token-1',
    expiresAt: 4_102_444_800_000,
    origin: 'https://relay.example.com',
    originSource: 'realtime',
    pairingUrl: 'wss://relay.example.com/ios/v1?token=seat-token-1',
  })
  return {
    options: {
      read,
      copy: async () => true,
      locale: loc.locale,
      subscribeInvalidations: (listener: () => void) => {
        invalidations = listener
        return () => { unsubs += 1 }
      },
    },
    loc,
    invalidate: () => { act(() => { invalidations() }) },
    unsubs: () => unsubs,
  }
}

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

describe('pair entry seat placement', () => {
  it('user finds the pair icon on the account launcher row and opens the pairing modal', async () => {
    // Given a wide sidebar footer shell built only from stable data-slot wrappers
    const shell = makeShell()
    const ctx = makeOptions()
    let dispose = () => {}
    await act(async () => { dispose = mountPairEntrySeat(ctx.options) })

    // When the pair trigger renders on that row
    const seat = document.querySelector<HTMLElement>(PAIR_SEAT_SELECTOR)
    const trigger = screen.getByRole('button', { name: zh['entry.label'] })

    // Then it is the launcher row's last child rather than a footer action, and clicking opens the QR modal
    expect(seat?.parentElement).toBe(shell.triggerRow)
    expect(shell.triggerRow.lastElementChild).toBe(seat)
    expect(shell.footerSlot.querySelector('[data-dsh-plugin="remote-bridge"]')).toBeNull()
    expect(seat?.getAttribute('data-wide')).toBe('wide')
    expect(isPairSeatMounted()).toBe(true)
    expect(trigger.getAttribute('data-dsh-part')).toBe('entry')
    expect(trigger.getAttribute('data-dsh-plugin')).toBe('remote-bridge')
    await act(async () => { fireEvent.click(trigger) })
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-part="qr"]')?.getAttribute('data-dsh-qr-value')).toBe('wss://relay.example.com/ios/v1?token=seat-token-1')
    })
    act(() => { dispose() })
    expect(document.querySelector(PAIR_SEAT_SELECTOR)).toBeNull()
    expect(isPairSeatMounted()).toBe(false)
  })

  it('operator re-seats the icon above the collapsed rail stack and back on the launcher row on expand', () => {
    // Given a mounted wide seat on the launcher row
    const shell = makeShell()
    const ctx = makeOptions()
    let dispose = () => {}
    act(() => { dispose = mountPairEntrySeat(ctx.options) })
    const seat = document.querySelector<HTMLElement>(PAIR_SEAT_SELECTOR)
    expect(shell.triggerRow.contains(seat!)).toBe(true)

    // When the host marks the frame collapsed and then expanded again
    shell.frame.setAttribute('data-sidebar-collapsed', 'true')
    shell.accountButton.setAttribute('data-collapsed', 'true')
    ctx.invalidate()
    const inRail = shell.foot.firstElementChild === seat && !shell.triggerRow.contains(seat!) && seat?.getAttribute('data-wide') === 'rail'
    shell.frame.removeAttribute('data-sidebar-collapsed')
    shell.accountButton.setAttribute('data-collapsed', 'false')
    ctx.invalidate()

    // Then rail mode uses the foot area top with data-wide=rail and expand returns to the launcher row
    expect(inRail).toBe(true)
    expect(shell.triggerRow.contains(seat!)).toBe(true)
    expect(seat?.getAttribute('data-wide')).toBe('wide')
    act(() => { dispose() })
    expect(ctx.unsubs()).toBe(1)
    expect(ctx.loc.listenerCount()).toBe(0)
  })

  it('operator treats the account button data-collapsed attribute as the rail signal without a frame attribute', () => {
    // Given a collapsed account button whose frame carries no collapse attribute
    const shell = makeShell({ collapsed: true })
    shell.frame.removeAttribute('data-sidebar-collapsed')
    const ctx = makeOptions()
    let dispose = () => {}
    act(() => { dispose = mountPairEntrySeat(ctx.options) })

    // When the seat mounts
    const seat = document.querySelector<HTMLElement>(PAIR_SEAT_SELECTOR)

    // Then it uses the foot area top rail seat instead of crowding the 36px trigger row
    expect(shell.foot.firstElementChild).toBe(seat)
    expect(shell.triggerRow.contains(seat!)).toBe(false)
    expect(seat?.getAttribute('data-wide')).toBe('rail')
    act(() => { dispose() })
  })

  it('operator re-seats when the host toggles only a data attribute without a child-list mutation', async () => {
    // Given a mounted wide seat on the launcher row
    const shell = makeShell()
    const ctx = makeOptions()
    let dispose = () => {}
    act(() => { dispose = mountPairEntrySeat(ctx.options) })
    const seat = document.querySelector<HTMLElement>(PAIR_SEAT_SELECTOR)
    expect(seat?.parentElement).toBe(shell.triggerRow)

    // When the host flips the frame collapse attribute without touching child nodes
    shell.frame.setAttribute('data-sidebar-collapsed', 'true')
    // Then the attribute observer moves the same seat above the footer actions
    await waitFor(() => {
      expect(document.querySelector<HTMLElement>(PAIR_SEAT_SELECTOR)?.parentElement).toBe(shell.foot)
      expect(seat?.getAttribute('data-wide')).toBe('rail')
    })

    // When the host removes the collapse attribute again
    shell.frame.removeAttribute('data-sidebar-collapsed')
    // Then the same seat returns to the launcher row
    await waitFor(() => {
      expect(document.querySelector<HTMLElement>(PAIR_SEAT_SELECTOR)?.parentElement).toBe(shell.triggerRow)
      expect(seat?.getAttribute('data-wide')).toBe('wide')
    })
    act(() => { dispose() })
  })

  it('operator anchors on the settings slot trigger row when the launcher slot is absent', () => {
    // Given a shell where SettingsRoot used its fallback settings trigger without a settings.launcher slot
    const shell = makeShell({ launcherSlot: false })
    const ctx = makeOptions()
    let dispose = () => {}
    act(() => { dispose = mountPairEntrySeat(ctx.options) })

    // When the seat mounts
    const seat = document.querySelector<HTMLElement>(PAIR_SEAT_SELECTOR)

    // Then it still lands inside the trigger row
    expect(seat?.parentElement).toBe(shell.triggerRow)
    expect(seat?.getAttribute('data-wide')).toBe('wide')
    act(() => { dispose() })
  })

  it('operator leaves the native footer action fallback visible while the account row anchors are missing', () => {
    // Given a page without any settings slot anchors
    document.body.innerHTML = ''
    const ctx = makeOptions()
    let dispose = () => {}
    act(() => { dispose = mountPairEntrySeat(ctx.options) })
    const view = render(<PairEntryFallback wide read={ctx.options.read} copy={ctx.options.copy} t={ctx.loc.t} />)

    // When there is no seat to mount
    // Then the native slot component renders the trigger and no detached seat exists
    expect(isPairSeatMounted()).toBe(false)
    expect(document.querySelector(PAIR_SEAT_SELECTOR)).toBeNull()
    expect(view.container.querySelector('[data-dsh-part="entry"]')?.getAttribute('data-wide')).toBe('wide')

    // When the host renders the real account row and the seat mounts
    makeShell()
    ctx.invalidate()
    // Then the fallback yields to the single account-row seat
    expect(isPairSeatMounted()).toBe(true)
    expect(view.container.querySelector('[data-dsh-part="entry"]')).toBeNull()
    expect(document.querySelectorAll(PAIR_SEAT_SELECTOR).length).toBe(1)
    act(() => { dispose() })
    expect(view.container.querySelector('[data-dsh-part="entry"]')?.getAttribute('aria-label')).toBe(zh['entry.label'])
  })

  it('operator re-seats into a rebuilt triggerRow without duplicating the seat', () => {
    // Given a mounted wide seat on the initial launcher row
    const shell = makeShell()
    const ctx = makeOptions()
    let dispose = () => {}
    act(() => { dispose = mountPairEntrySeat(ctx.options) })
    const seat = document.querySelector<HTMLElement>(PAIR_SEAT_SELECTOR)!

    // When the shell replaces the triggerRow and invalidates the seat
    const rebuilt = shell.triggerRow.cloneNode(true) as HTMLElement
    rebuilt.querySelector('[data-dsh-remote-bridge-seat]')?.remove()
    shell.triggerRow.replaceWith(rebuilt)
    ctx.invalidate()

    // Then exactly one seat moves into the rebuilt row
    expect(rebuilt.contains(seat)).toBe(true)
    expect(rebuilt.lastElementChild).toBe(seat)
    expect(document.querySelectorAll(PAIR_SEAT_SELECTOR).length).toBe(1)
    act(() => { dispose() })
  })

  it('user sees translated labels follow locale changes without remounting', () => {
    // Given a mounted seat with Chinese locale
    makeShell()
    const ctx = makeOptions('zh')
    let dispose = () => {}
    act(() => { dispose = mountPairEntrySeat(ctx.options) })
    expect(screen.getByRole('button', { name: zh['entry.label'] }).textContent).toBe('')

    // When locale switches to English
    act(() => { ctx.loc.setLang('en') })

    // Then the trigger accessible name and title follow the new locale
    expect(screen.getByRole('button', { name: en['entry.label'] }).getAttribute('title')).toBe(en['entry.label'])
    act(() => { dispose() })
  })

  it('operator mounts a single seat even when mount is called twice and ships the non-squeeze row-fit CSS rules', async () => {
    // Given one mounted seat and the stylesheet that fits the launcher row
    makeShell()
    const ctx = makeOptions()
    let disposeA = () => {}
    let disposeB = () => {}
    await act(async () => {
      disposeA = mountPairEntrySeat(ctx.options)
      disposeB = mountPairEntrySeat(ctx.options)
    })

    // When both handles are read before dispose
    const seats = document.querySelectorAll(PAIR_SEAT_SELECTOR)
    act(() => { disposeB(); disposeA() })

    // Then only one seat ever existed, its disposer was idempotent and seat CSS stays flex-only without :has()
    expect(seats.length).toBe(1)
    expect(document.querySelector(PAIR_SEAT_SELECTOR)).toBeNull()
    expect(css).toContain('width: var(--pair-seat)')
    expect(css).toContain('flex: none')
    expect(css).toContain('margin-inline-start: auto')
    expect(css).not.toContain(':has(')
  })
})
