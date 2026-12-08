// The official page has no list-end slot, so this mounts a sibling React root after its installed panel.

import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { subscribeBodyInvalidations } from './body-mutations.ts'
import { BuiltinPlugins, type BuiltinPluginsProps } from './BuiltinPlugins.tsx'
import css from './plugin-manager.module.css'

export const BUILTIN_GROUP_MOUNT_SELECTOR = '[data-dsh-plugin-manager-builtin]'

export interface BuiltinGroupMountOptions {
  props: () => BuiltinPluginsProps
  subscribe?: (listener: () => void) => () => void
}

export function builtinGroupSeat(): HTMLElement | undefined {
  const page = document.querySelector('[data-plugin-panel]')
  const panel = page?.querySelector('[data-plugin-group="bundles"]')?.parentElement
  return panel instanceof HTMLElement ? panel : undefined
}

export function mountBuiltinPluginGroup(options: BuiltinGroupMountOptions): () => void {
  if (typeof document === 'undefined') return () => {}
  // DOM idempotency also covers HMR re-injection.
  if (document.querySelector(BUILTIN_GROUP_MOUNT_SELECTOR) !== null) return () => {}

  const container = document.createElement('div')
  container.setAttribute('data-dsh-plugin-manager-builtin', '')
  container.className = css.builtinMount
  const root: Root = createRoot(container)
  const render = (): void => {
    root.render(createElement(BuiltinPlugins, options.props()))
  }
  render()

  // React may append its own blocks after the panel, so anchor to the panel's next sibling.
  const place = (): void => {
    const seat = builtinGroupSeat()
    if (seat === undefined) {
      container.remove()
      return
    }
    if (container.previousElementSibling !== seat) seat.after(container)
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
