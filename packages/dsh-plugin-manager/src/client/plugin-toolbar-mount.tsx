// The official page has no heading-adjacent slot, so this mounts a sibling React root in the Installed heading.

import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { subscribeBodyInvalidations } from './body-mutations.ts'
import { PluginListToolbar, type PluginListToolbarProps } from './PluginListToolbar.tsx'
import css from './plugin-manager.module.css'

export const TOOLBAR_MOUNT_SELECTOR = '[data-dsh-plugin-manager-toolbar]'
export const OFFICIAL_TOOLBAR_SELECTOR = '[data-plugin-toolbar]'

export type PluginListToolbarMountInput = Omit<PluginListToolbarProps, 't'> & {
  t: PluginListToolbarProps['t']
}

export interface PluginToolbarMountOptions {
  props: () => PluginListToolbarMountInput
  subscribe?: (listener: () => void) => () => void
}

// Official class names are hashed, so locate the heading through data attributes and DOM position.
export function toolbarSeat(): HTMLElement | undefined {
  const page = document.querySelector('[data-plugin-panel]')
  if (page === null) return undefined
  const head = page.querySelector('[data-plugin-group="bundles"]')?.firstElementChild
  if (head instanceof HTMLElement) return head
  const host = page.querySelector<HTMLElement>(OFFICIAL_TOOLBAR_SELECTOR)
  return host ?? undefined
}

export function mountPluginListToolbar(options: PluginToolbarMountOptions): () => void {
  if (typeof document === 'undefined') return () => {}
  // DOM idempotency also covers HMR re-injection.
  if (document.querySelector(TOOLBAR_MOUNT_SELECTOR) !== null) return () => {}

  const container = document.createElement('div')
  container.setAttribute('data-dsh-plugin-manager-toolbar', '')
  container.className = css.mount
  const root: Root = createRoot(container)
  const render = (): void => {
    root.render(createElement(PluginListToolbar, options.props()))
  }
  render()

  const place = (): void => {
    const seat = toolbarSeat()
    if (seat === undefined) {
      container.remove()
      return
    }
    const officialToolbar = seat.hasAttribute('data-plugin-toolbar')
    container.setAttribute('data-dsh-plugin-manager-seat', officialToolbar ? 'official-toolbar' : 'legacy-heading')
    if (officialToolbar) {
      // Batch update/restart controls sit before the official Refresh and Add plugin actions.
      if (seat.firstElementChild !== container) seat.prepend(container)
    } else if (container.parentElement !== seat) {
      seat.append(container)
    }
  }
  place()

  const unsubscribeBody = subscribeBodyInvalidations(place)
  const unsubscribeLocale = options.subscribe === undefined ? ((): void => {}) : options.subscribe(render)

  return () => {
    unsubscribeBody()
    unsubscribeLocale()
    root.unmount()
    container.remove()
  }
}
