import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-remote-connection/client'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { mountPairEntrySeat, PairEntryFallback, PAIR_FALLBACK_ID, PAIR_FALLBACK_ORDER, PAIR_FALLBACK_SLOT } from './pair-entry-seat.tsx'
import { RemoteConnectionExtension } from './RemoteConnectionExtension.tsx'
import { readPairToken } from './pair-token.ts'
import { registerPresentToolview } from './toolview-slot.ts'
import { en, zh, type RemoteBridgeKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'remote-bridge': RemoteBridgeKey
  }
}

const NS = 'remote-bridge'

const ENTRY_ID = 'remote-bridge'

export const inject = ['slots', 'locale']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    try {
      return ctx.locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'remote-bridge: dictionaries')

  ctx.slots.inject(PAIR_FALLBACK_SLOT, () => {
    try {
      return ctx.slots.register({
        name: PAIR_FALLBACK_SLOT,
        id: PAIR_FALLBACK_ID,
        order: PAIR_FALLBACK_ORDER,
        locale: NS,
        inject: () => ({ read: readPairToken, copy: writeClipboard }),
      }, PairEntryFallback)
    } catch {
      return () => {}
    }
  })

  ctx.effect(() => mountPairEntrySeat({
    read: readPairToken,
    copy: writeClipboard,
    locale: {
      bind: (ns: string) => ctx.locale.bind(ns),
      subscribe: (listener: () => void) => ctx.locale.subscribe(listener),
    },
  }), 'remote-bridge: account row pair seat')

  ctx.slots.inject('settings.remoteConnection.extensions', () => {
    try {
      return ctx.slots.register({
        name: 'settings.remoteConnection.extensions',
        id: `${ENTRY_ID}-ios`,
        order: 20,
        locale: NS,
        inject: () => ({ read: readPairToken, copy: writeClipboard }),
      }, RemoteConnectionExtension)
    } catch {
      return () => {}
    }
  })

  registerPresentToolview(ctx, NS)
}

export type { PairEntryProps } from './PairEntry.tsx'
export type { RemoteConnectionExtensionCardProps } from './RemoteConnectionExtension.tsx'
export type { PairCopyState, PairPanelProps, PairPanelState } from './PairPanel.tsx'
export type { PairTokenFetch, PairTokenOutcome, PairTokenResponse, ReadPairTokenOptions } from './pair-token.ts'
export type { RemoteBridgeKey } from './locales.ts'
