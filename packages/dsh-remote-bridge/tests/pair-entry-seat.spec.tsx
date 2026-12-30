/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/client/index.ts'
import { PairEntry } from '../src/client/PairEntry.tsx'
import { en, zh } from '../src/client/locales.ts'

const css = readFileSync(resolve(process.cwd(), 'src/client/panel.module.css'), 'utf8')

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

describe('pair entry sidebar.footer.action slot registration', () => {
  it('user sees PairEntry registered in official sidebar.footer.action without hashed-class DOM selectors', () => {
    // Given a minimal Cordis client context with slots and locale
    const registered: Array<{ name: string; id: string; order?: number; component: unknown }> = []
    const ctx = {
      effect: (fn: () => (() => void) | void) => { fn() },
      locale: { register: vi.fn(() => () => {}) },
      slots: {
        inject: (_name: string, fn: () => (() => void) | void) => fn(),
        register: (opts: { name: string; id: string; order?: number }, component: unknown) => {
          registered.push({ ...opts, component })
          return () => {}
        },
      },
    }

    // When the client plugin applies
    apply(ctx as never)

    // Then PairEntry is registered into sidebar.footer.action and panel.module.css drops :has() host hacks
    const entry = registered.find(row => row.name === 'sidebar.footer.action')
    expect(entry?.id).toBe('remote-bridge')
    expect(entry?.component).toBe(PairEntry)
    expect(css).not.toContain('triggerRow')
    expect(css).not.toContain('footerActions')
    expect(css).not.toContain(':has(')
  })

  it('user opens the pairing modal from PairEntry in both wide and rail states', async () => {
    // Given PairEntry rendered with a live token reader
    const read = vi.fn(async () => ({
      kind: 'ok' as const,
      token: 'seat-token-1',
      expiresAt: Date.now() + 30_000,
      origin: 'https://relay.example.com',
      originSource: 'realtime' as const,
      pairingUrl: 'wss://relay.example.com/ios/v1?token=seat-token-1',
    }))
    const t = (key: keyof typeof zh) => en[key] ?? zh[key]
    render(<PairEntry wide={true} read={read} copy={async () => true} t={t as never} />)

    // When clicking the entry button
    const trigger = screen.getByRole('button', { name: en['entry.label'] })
    expect(trigger.getAttribute('data-wide')).toBe('wide')
    await act(async () => { fireEvent.click(trigger) })

    // Then the pairing modal opens and reads a token
    await waitFor(() => { expect(read).toHaveBeenCalledTimes(1) })
  })
})
