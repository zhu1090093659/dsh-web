/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { mountPairEntrySeat, PAIR_SEAT_SELECTOR, type PairSeatLocale } from '../src/client/pair-entry-seat.tsx'
import type { PairTokenOutcome } from '../src/client/pair-token.ts'
import { en, zh, type RemoteBridgeKey } from '../src/client/locales.ts'

const css = readFileSync(resolve(process.cwd(), 'src/client/panel.module.css'), 'utf8')

function makeLocale(initialLang: 'zh' | 'en' = 'zh') {
  let lang = initialLang
  const listeners = new Set<() => void>()
  const enEntry = en['entry.label']
  const locale: PairSeatLocale = {
    bind: () => (key: string) => (lang === 'zh' ? zh[key as RemoteBridgeKey] : key === 'entry.label' ? enEntry : zh[key as RemoteBridgeKey]) ?? key,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    locale,
    setLang(next: 'zh' | 'en') {
      lang = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

function makeShell() {
  document.body.innerHTML = ''
  const foot = document.createElement('div')
  foot.className = 'SidebarRoot-footArea-x'
  const actions = document.createElement('div')
  actions.className = 'SidebarRoot-footerActions-x'
  const settingsArea = document.createElement('div')
  settingsArea.className = 'SidebarRoot-settingsArea-x'
  const triggerRow = document.createElement('div')
  triggerRow.className = 'SettingsRoot-triggerRow-x'
  const slot = document.createElement('div')
  slot.setAttribute('data-slot', 'settings.launcher')
  slot.style.display = 'contents'
  const accountRoot = document.createElement('div')
  accountRoot.className = 'AccountMenu-root-x'
  const accountButton = document.createElement('button')
  accountButton.setAttribute('data-collapsed', 'false')
  accountButton.textContent = '已登录 DeepSeek'
  accountRoot.append(accountButton)
  slot.append(accountRoot)
  triggerRow.append(slot)
  settingsArea.append(triggerRow)
  foot.append(actions, settingsArea)
  document.body.append(foot)
  return { foot, actions, settingsArea, triggerRow, accountButton }
}

function makeOptions(lang: 'zh' | 'en' = 'zh') {
  const loc = makeLocale(lang)
  let invalidations: () => void = () => {}
  let unsubs = 0
  const read = async (): Promise<PairTokenOutcome> => ({
    kind: 'ok',
    token: 'seat-token-1',
    expiresAt: Date.now() + 30_000,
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
    // Given a wide sidebar footer with an account launcher row
    const shell = makeShell()
    const ctx = makeOptions()
    let dispose = () => {}
    await act(async () => { dispose = mountPairEntrySeat(ctx.options) })

    // When the pair trigger renders on that row
    const seat = document.querySelector<HTMLElement>(PAIR_SEAT_SELECTOR)
    const trigger = screen.getByRole('button', { name: zh['entry.label'] })

    // Then it sits inside the launcher row rather than footerActions, and clicking opens the QR modal
    expect(shell.triggerRow.contains(seat)).toBe(true)
    expect(shell.actions.querySelector('[data-dsh-plugin="remote-bridge"]')).toBeNull()
    expect(seat?.getAttribute('data-wide')).toBe('wide')
    expect(trigger.getAttribute('data-dsh-part')).toBe('entry')
    await act(async () => { fireEvent.click(trigger) })
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-part="qr"]')?.getAttribute('data-dsh-qr-value')).toBe('wss://relay.example.com/ios/v1?token=seat-token-1')
    })
    act(() => { dispose() })
    expect(document.querySelector(PAIR_SEAT_SELECTOR)).toBeNull()
  })

  it('operator re-seats the icon to footerActions in the collapsed rail and back on expand', () => {
    // Given a mounted wide seat on the launcher row
    const shell = makeShell()
    const ctx = makeOptions()
    let dispose = () => {}
    act(() => { dispose = mountPairEntrySeat(ctx.options) })
    const seat = document.querySelector<HTMLElement>(PAIR_SEAT_SELECTOR)
    expect(shell.triggerRow.contains(seat!)).toBe(true)

    // When the sidebar collapses to the rail and then expands again
    shell.accountButton.setAttribute('data-collapsed', 'true')
    ctx.invalidate()
    const inRail = shell.actions.contains(seat!) && seat?.getAttribute('data-wide') === 'rail'
    shell.accountButton.setAttribute('data-collapsed', 'false')
    ctx.invalidate()

    // Then rail mode uses footerActions with data-wide=rail and expand returns to the launcher row
    expect(inRail).toBe(true)
    expect(shell.triggerRow.contains(seat!)).toBe(true)
    expect(seat?.getAttribute('data-wide')).toBe('wide')
    act(() => { dispose() })
    expect(ctx.unsubs()).toBe(1)
    expect(ctx.loc.listenerCount()).toBe(0)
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

  it('operator mounts a single seat even when mount is called twice and ships the row-fit CSS rules', async () => {
    // Given one mounted seat and the stylesheet that fits the launcher row
    makeShell()
    const ctx = makeOptions()
    let disposeA = () => {}
    let disposeB = () => {}
    act(() => {
      disposeA = mountPairEntrySeat(ctx.options)
      disposeB = mountPairEntrySeat(ctx.options)
    })

    // When both handles are read before dispose
    const seats = document.querySelectorAll(PAIR_SEAT_SELECTOR)
    act(() => { disposeB(); disposeA() })

    // Then only one seat ever existed, its disposer was idempotent and CSS shrink rules are present
    expect(seats.length).toBe(1)
    expect(document.querySelector(PAIR_SEAT_SELECTOR)).toBeNull()
    expect(css).toContain('[data-dsh-remote-bridge-seat][data-wide=\'wide\']')
    expect(css).toContain('width: fit-content')
  })
})
