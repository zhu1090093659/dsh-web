
export const BROWSER_TAB_KIND = 'browser'

export interface TabTypeRegistry {
  get(kind: string): unknown
}

export interface SidebarRightSeat {
  openTab(kind: string, options: { params: { url: string } }): void
}

export interface ExternalLinkContext {
  get?(name: string): unknown
  sidebarRight?: SidebarRightSeat
}

/** Open one URL in a new browser tab: the fallback when no sidebar browser exists. */
export function openInNewTab(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer')
}

/**
 * Build the card's external-link opener.
 * @param ctx - client context (its services decide the seat).
 * @param fallback - what to do when the sidebar browser is unavailable; tests inject a recorder.
 * @returns an opener that never throws.
 */
export function createExternalLinkOpener(
  ctx: ExternalLinkContext,
  fallback: (url: string) => void = openInNewTab,
): (url: string) => void {
  return (url: string): void => {
    let registry: TabTypeRegistry | undefined
    try {
      registry = ctx.get?.('sidebarRightTabs') as TabTypeRegistry | undefined
    } catch {
      registry = undefined
    }
    let declared = false
    try {
      declared = typeof registry?.get === 'function' && registry.get(BROWSER_TAB_KIND) !== undefined
    } catch {
      declared = false
    }
    if (declared && ctx.sidebarRight !== undefined) {
      ctx.sidebarRight.openTab(BROWSER_TAB_KIND, { params: { url } })
      return
    }
    fallback(url)
  }
}
