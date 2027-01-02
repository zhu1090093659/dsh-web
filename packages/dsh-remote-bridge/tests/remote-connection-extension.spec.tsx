// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { apply } from '../src/client/index.ts'
import { en, type RemoteBridgeKey } from '../src/client/locales.ts'
import { RemoteConnectionExtension } from '../src/client/RemoteConnectionExtension.tsx'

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
  it('operator mounts the pairing seat on the account launcher row alongside settings.remoteConnection.extensions', () => {
    // Given a sidebar shell with an account launcher row and a client context exposing slots, locale and effects
    document.body.innerHTML = '<div class="h_footArea"><div class="h_footerActions"></div><div class="h_settingsArea"><div class="s_triggerRow"><div data-slot="settings.launcher" style="display: contents"><div class="a_root"><button data-collapsed="false">已登录 DeepSeek</button></div></div></div></div></div>'
    const registrations: Array<{ name: string; id?: string; order?: number; component: unknown }> = []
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
          registrations.push({ name: options.name, id: options.id, order: options.order, component })
          return () => {}
        },
      },
    } as unknown as ClientContext

    // When the remote-bridge client plugin applies
    act(() => { apply(ctx) })
    const injectedSeat = document.querySelector('[data-dsh-remote-bridge-seat]')
    const seatInTriggerRow = document.querySelector('.s_triggerRow')?.contains(injectedSeat) ?? false
    const entryButtonMounted = document.querySelector('[data-dsh-plugin="remote-bridge"][data-dsh-part="entry"]') !== null
    act(() => { for (const run of cleanups.splice(0)) run() })

    // Then the settings extension slot is registered, the triggerRow owns the seat during apply, and no sidebar.footer.action entry exists
    const ext = registrations.find(entry => entry.name === 'settings.remoteConnection.extensions')
    const footer = registrations.find(entry => entry.name === 'sidebar.footer.action')
    expect(ext?.id).toBe('remote-bridge-ios')
    expect(ext?.component).toBe(RemoteConnectionExtension)
    expect(footer).toBeUndefined()
    expect(injectedSeat?.getAttribute('data-wide')).toBe('wide')
    expect(seatInTriggerRow).toBe(true)
    expect(entryButtonMounted).toBe(true)
    expect(document.querySelector('[data-dsh-remote-bridge-seat]')).toBeNull()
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
