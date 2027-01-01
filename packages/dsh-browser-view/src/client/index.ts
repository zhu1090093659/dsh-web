import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { createLiveTitleStore } from './live-title.ts'
import { createBrowserViewCloseGuard, supportsOccurrenceLifecycle, type SidebarRightLifecycleFace } from './close-guard.ts'
import { en, zh, type BrowserViewKey } from './locales.ts'
import { BrowserViewPanel } from './panel.tsx'
import { BROWSER_VIEW_TAB_ID, BROWSER_VIEW_TAB_KIND, browserViewTabDefinition } from './tab-type.ts'
import { BrowserViewTabTitle } from './tab-title.tsx'
import { registerScreenshotToolview } from './screenshot-toolview-slot.ts'
import { BROWSER_VIEW_CONFIG_KEYS, BrowserViewConfig } from './config.tsx'
import { bindBrowserViewSettingsForm, BrowserViewSettingsCard, BrowserViewSettingsCardController } from './BrowserViewSettingsCard.tsx'
import { installPluginCard } from './plugin-card-seat.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'browser-view': BrowserViewKey
  }

  interface SlotMap {
    'web-ui.plugin.item': { kind: 'list'; scope: 'root'; owner: { children?: never } }
  }
}

const NS = 'browser-view'

export const inject = ['slots', 'locale', 'sidebarRightTabs', 'configForms', 'remote']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    try {
      return ctx.locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'browser-view: dictionaries')

  let translate: ((key: BrowserViewKey) => string) | undefined
  try {
    translate = ctx.locale.bind(NS)
  } catch {
  }
  const copy = (key: BrowserViewKey): string => translate?.(key) ?? zh[key]

  ctx.effect(() => {
    try {
      return ctx.sidebarRightTabs.register(browserViewTabDefinition(copy))
    } catch {
      return () => {}
    }
  }, 'browser-view: tab type')

  const liveTitle = createLiveTitleStore()
  const closeGuard = createBrowserViewCloseGuard()
  const readSidebarRight = (): SidebarRightLifecycleFace | undefined => {
    try {
      return (ctx as unknown as { get?(name: string): unknown }).get?.('sidebarRight') as SidebarRightLifecycleFace | undefined
    } catch {
      return undefined
    }
  }
  const sidebarRight = readSidebarRight()

  if (typeof sidebarRight?.registerCloseHandler === 'function') {
    const registerClose = sidebarRight.registerCloseHandler.bind(sidebarRight)
    ctx.effect(() => {
      const unregister = registerClose(BROWSER_VIEW_TAB_KIND, (sessionId, tab) => {
        if (!supportsOccurrenceLifecycle(sidebarRight, sessionId, tab.id)) return undefined
        if (!closeGuard.shouldInterceptClose(sessionId, tab.id)) return undefined
        if (sidebarRight.mounted?.getSnapshot() === sessionId) {
          sidebarRight.focus?.(tab.id, { reveal: true })
        }
        return false
      })
      return () => {
        closeGuard.clearAll()
        unregister()
      }
    }, 'browser-view: close guard')
  }

  ctx.slots.inject('sidebar.right.pane.tab', () => {
    try {
      return ctx.slots.register(
        {
          name: 'sidebar.right.pane.tab',
          key: BROWSER_VIEW_TAB_ID,
          locale: NS,
          inject: (sessionId: string) => ({ sessionId, liveTitle, closeGuard, sidebarRight }),
        },
        BrowserViewPanel,
      )
    } catch {
      return () => {}
    }
  })

  registerScreenshotToolview(ctx, NS)

  ctx.slots.inject('sidebar.right.pane.tab.title', () => {
    try {
      return ctx.slots.register(
        {
          name: 'sidebar.right.pane.tab.title',
          key: BROWSER_VIEW_TAB_ID,
          locale: NS,
          inject: (sessionId: string) => ({ sessionId, liveTitle }),
        },
        BrowserViewTabTitle,
      )
    } catch {
      return () => {}
    }
  })

  ctx.slots.inject('plugins.row.config', () => {
    const disposers: Array<() => void> = []
    for (const key of BROWSER_VIEW_CONFIG_KEYS) {
      try {
        disposers.push(ctx.slots.register({ name: 'plugins.row.config', key, locale: NS }, BrowserViewConfig))
      } catch {
      }
    }
    return () => { for (const dispose of disposers) dispose() }
  })

  const settingsCard = new BrowserViewSettingsCardController(bindBrowserViewSettingsForm(ctx))
  installPluginCard(ctx, {
    bundle: '@linxin666/dsh-client-ui-browser-view',
    id: 'browser-view',
    order: 95,
    locale: NS,
    inject: () => settingsCard.inject(),
    component: BrowserViewSettingsCard,
  })
  ctx.effect(() => () => { settingsCard.dispose() }, 'browser-view: settings card')
}

export type { BrowserViewPanelFace, BrowserViewPanelProps, BrowserViewSocketFactory } from './panel.tsx'
export type { BrowserViewLiveTitleStore } from './live-title.ts'
export type { BrowserViewTabParams } from './tab-type.ts'
export type { BrowserViewTabTitleFace, BrowserViewTabTitleProps } from './tab-title.tsx'
export type { BrowserViewFrame, BrowserViewSocketStatus } from './socket.ts'
export type { BrowserViewKey } from './locales.ts'
