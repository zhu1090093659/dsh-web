/**
 * The kind must stay distinct from the official `browser` kind: extension-band
 * registration would otherwise take over the shipped browser tab.
 */
import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { BrowserViewGuideGlyph } from './guide-icon.tsx'
import type { BrowserViewKey } from './locales.ts'

export const BROWSER_VIEW_TAB_KIND = 'browser-view'

export const BROWSER_VIEW_TAB_ID = '@linxin666/dsh-client-ui-browser-view'

export const BROWSER_VIEW_GUIDE_ENTRY_ID = 'open'

export const BROWSER_VIEW_GUIDE_ENTRY_ORDER = 40

export interface BrowserViewTabParams {
  readonly tabId?: string
}

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    'browser-view': BrowserViewTabParams
  }
}

export function browserViewTabDefinition(t: (key: BrowserViewKey) => string): SidebarRightTabDefinition {
  return {
    id: BROWSER_VIEW_TAB_ID,
    kind: BROWSER_VIEW_TAB_KIND,
    // Keep visited bodies mounted so switching chips does not redial the screencast socket.
    keepMounted: true,
    priority: 'extension',
    title: () => t('tab.title'),
    guide: [{
      id: BROWSER_VIEW_GUIDE_ENTRY_ID,
      order: BROWSER_VIEW_GUIDE_ENTRY_ORDER,
      title: () => t('tab.title'),
      description: () => t('guide.description'),
      icon: BrowserViewGuideGlyph,
    }],
  }
}
