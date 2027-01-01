// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { apply } from '../src/client/index.ts'
import { en, type RemoteBridgeKey } from '../src/client/locales.ts'
import { RemoteConnectionExtension } from '../src/client/RemoteConnectionExtension.tsx'
import { PairEntry } from '../src/client/PairEntry.tsx'
import { PAIR_ENTRY_ID, PAIR_ENTRY_SLOT } from '../src/client/pair-entry-seat.tsx'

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
  it('operator registers the pairing seat in native sidebar.footer.action alongside settings.remoteConnection.extensions', async () => {
    // Given a client context exposing slots.inject, slots.register, locale and effects
    document.body.innerHTML = ''
    const registrations: Array<{ name: string; id?: string; order?: number; options: Record<string, unknown>; component: unknown }> = []
    const injectedSeats: string[] = []
    const cleanups: Array<() => void> = []
    const ctx = {
      effect: (fn: () => unknown) => {
        const cleanupFn = fn()
        if (typeof cleanupFn === 'function') cleanups.push(cleanupFn as () => void)
        return () => {}
      },
      locale: { register: () => () => {}, bind: () => t, subscribe: () => () => {} },
      slots: {
        inject: (name: string, cb: () => unknown) => {
          injectedSeats.push(name)
          const dispose = cb()
          const disposeFn = typeof dispose === 'function' ? dispose as () => void : undefined
          if (disposeFn !== undefined) cleanups.push(disposeFn)
          return () => { disposeFn?.() }
        },
        register: (options: Record<string, unknown> & { name: string; id?: string; order?: number }, component: unknown) => {
          registrations.push({ name: options.name, id: options.id, order: options.order, options, component })
          return () => {}
        },
      },
    } as unknown as ClientContext

    // When the remote-bridge client plugin applies
    act(() => { apply(ctx) })

    // Then both official slots are injected, settings extension and sidebar.footer.action entries are registered, and apply mounts zero imperative DOM
    const ext = registrations.find(entry => entry.name === 'settings.remoteConnection.extensions')
    const footer = registrations.find(entry => entry.name === PAIR_ENTRY_SLOT)
    expect(ext?.id).toBe('remote-bridge-ios')
    expect(ext?.component).toBe(RemoteConnectionExtension)
    expect(injectedSeats).toContain('settings.remoteConnection.extensions')
    expect(injectedSeats).toContain(PAIR_ENTRY_SLOT)
    expect(footer?.id).toBe(PAIR_ENTRY_ID)
    expect(footer?.component).toBe(PairEntry)
    expect(document.body.children).toHaveLength(0)

    // When the slot host renders the registered footer entry with its inject face and wide owner prop
    if (footer === undefined) throw new Error('expected the sidebar.footer.action registration')
    const FooterComponent = footer.component as typeof PairEntry
    const injectFace = (footer.options.inject as () => Pick<ComponentProps<typeof PairEntry>, 'read' | 'copy'>)()
    const view = render(<FooterComponent {...injectFace} wide t={t} />)

    // Then the semantic pair trigger opens the live QR modal without any legacy seat wrapper
    const entryButton = screen.getByRole('button', { name: t('entry.label') })
    expect(entryButton.getAttribute('data-dsh-plugin')).toBe('remote-bridge')
    expect(entryButton.getAttribute('data-dsh-part')).toBe('entry')
    expect(document.querySelector('[data-dsh-remote-bridge-seat]')).toBeNull()
    await act(async () => { fireEvent.click(entryButton) })
    expect(entryButton.getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelector('[data-dsh-part="panel"]')?.getAttribute('data-dsh-part')).toBe('panel')

    view.unmount()
    act(() => { for (const run of cleanups.splice(0)) run() })
    expect(document.querySelector('[data-dsh-part="panel"]')).toBeNull()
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
