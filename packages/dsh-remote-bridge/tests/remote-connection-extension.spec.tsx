// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { apply } from '../src/client/index.ts'
import { en, type RemoteBridgeKey } from '../src/client/locales.ts'
import { RemoteConnectionExtension } from '../src/client/RemoteConnectionExtension.tsx'
import { PairEntryFallback } from '../src/client/pair-entry-seat.tsx'

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

const t: ComponentProps<typeof RemoteConnectionExtension>['t'] = (key, params) => {
  const raw = (en as Record<string, string>)[key as RemoteBridgeKey] ?? String(key)
  if (params === undefined) return raw
  return raw.replace(/\{(\w+)\}/g, (match, name: string) => String(params[name] ?? match))
}

describe('official settings.remoteConnection.extensions integration', () => {
  it('operator mounts the pairing seat on the account launcher row and keeps the native footer action as a hidden fallback', () => {
    // Given a sidebar shell built from stable data-slot wrappers and a client context exposing slots, locale and effects
    document.body.innerHTML = '<div data-dsh-frame><div><div><div data-slot="sidebar.footer.action" style="display: contents"></div><div><div data-slot="sidebar.settings" style="display: contents"><div><div data-slot="settings.launcher" style="display: contents"><div><button data-collapsed="false" aria-haspopup="menu">已登录 DeepSeek</button></div></div></div></div></div></div></div>'
    const registrations: Array<{ name: string; id?: string; order?: number; component: unknown; options: Record<string, unknown> }> = []
    const cleanups: Array<() => void> = []
    const ctx = {
      effect: (fn: () => unknown) => {
        const cleanupFn = fn()
        if (typeof cleanupFn === 'function') cleanups.push(cleanupFn as () => void)
        return () => {}
      },
      locale: { register: () => () => {}, bind: () => t, subscribe: () => () => {} },
      slots: {
        inject: (_name: string, cb: () => unknown) => { cb() },
        register: (options: { name: string; id?: string; order?: number }, component: unknown) => {
          registrations.push({ name: options.name, id: options.id, order: options.order, component, options: options as Record<string, unknown> })
          return () => {}
        },
      },
    } as unknown as ClientContext

    // When the remote-bridge client plugin applies
    act(() => { apply(ctx) })
    const injectedSeat = document.querySelector('[data-dsh-remote-bridge-seat]')
    const triggerRow = document.querySelector('[data-slot="settings.launcher"]')?.parentElement ?? null
    const seatInTriggerRow = triggerRow?.contains(injectedSeat) ?? false
    const entryButtonMounted = document.querySelector('[data-dsh-plugin="remote-bridge"][data-dsh-part="entry"]') !== null

    // Then the settings extension is registered and the footer action slot only holds the dormant fallback
    const ext = registrations.find(entry => entry.name === 'settings.remoteConnection.extensions')
    const footer = registrations.find(entry => entry.name === 'sidebar.footer.action')
    expect(ext?.id).toBe('remote-bridge-ios')
    expect(ext?.component).toBe(RemoteConnectionExtension)
    expect(footer?.id).toBe('remote-bridge')
    expect(footer?.component).toBe(PairEntryFallback)
    expect(injectedSeat?.getAttribute('data-wide')).toBe('wide')
    expect(seatInTriggerRow).toBe(true)
    expect(entryButtonMounted).toBe(true)

    // When the native fallback renders while the account-row seat is active and after it unmounts
    if (footer === undefined) throw new Error('expected the sidebar.footer.action fallback registration')
    const FooterComponent = footer.component as typeof PairEntryFallback
    const face = (footer.options.inject as () => Pick<ComponentProps<typeof PairEntryFallback>, 'read' | 'copy'>)()
    const fallbackView = render(<FooterComponent wide {...face} t={t} />)
    expect(fallbackView.container.querySelector('[data-dsh-part="entry"]')).toBeNull()
    act(() => { for (const run of cleanups.splice(0)) run() })
    expect(document.querySelector('[data-dsh-remote-bridge-seat]')).toBeNull()
    expect(fallbackView.container.querySelector('[data-dsh-part="entry"]')?.getAttribute('data-wide')).toBe('wide')
    fallbackView.unmount()
  })

  it('user opening the Remote Connection extension card requests a pairing code and opens the QR modal', async () => {
    // Given an extension card rendered in the official Remote Connection settings panel
    let readCount = 0
    const read = async () => {
      readCount += 1
      return {
        kind: 'ok' as const,
        token: 'dsh-pair-token-123',
        expiresAt: 4_102_444_800_000,
        origin: 'https://relay.example.com',
        originSource: 'realtime' as const,
        pairingUrl: 'https://relay.example.com/pair?token=dsh-pair-token-123',
      }
    }
    const copy = async () => true
    const view = render(<RemoteConnectionExtension read={read} copy={copy} t={t} />)
    const card = view.container.querySelector('[data-dsh-part="remote-connection-extension"]')
    expect(card?.getAttribute('data-dsh-plugin')).toBe('remote-bridge')
    // When the user clicks the pairing button
    fireEvent.click(screen.getByRole('button', { name: t('entry.label') }))
    // Then the host pair-token route is queried and the pairing modal renders the pairing URL
    await waitFor(() => {
      expect(readCount).toBe(1)
      expect(screen.getByRole('button', { name: t('action.copy') }).tagName).toBe('BUTTON')
    })
    const qr = document.querySelector('[data-dsh-qr-value]')
    expect(qr?.getAttribute('data-dsh-qr-value')).toContain('dsh-pair-token-123')
  })
})
