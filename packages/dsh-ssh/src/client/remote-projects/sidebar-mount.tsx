/**
 * Seats the aggregated Remote Projects tree inside the sidebar's expanded
 * scrollport (`[data-sidebar-scrollport]`) directly below the local workspace
 * region, without touching WorkspaceBrowser internals. Automatically detaches
 * when the sidebar collapses to its narrow rail and re-seats on shell redraws.
 */

import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SshApi } from '../api.ts'
import type { RemoteProjectsController } from './controller.ts'
import { AddRemoteProjectDialogHost, SidebarRemoteProjects } from './SidebarRemoteProjects.tsx'
import { SessionMetaCache } from './session-meta.ts'

export const SIDEBAR_REMOTE_PROJECTS_HOST_ATTR = 'data-dsh-ssh-remote-projects-host'
const SCROLLPORT_SELECTOR = '[data-sidebar-scrollport]'
const FILTER_HIDDEN_ATTR = 'data-dsh-ssh-hidden-by-filter'

function findLocalRegion(scrollport: HTMLElement, exclude: HTMLElement | null): HTMLElement | null {
  for (const child of Array.from(scrollport.children)) {
    if (child === exclude || !(child instanceof HTMLElement)) continue
    if (
      child.querySelector('[data-dsh-slot="sidebar.region"]') !== null
      || /regionArea/.test(child.className)
    ) {
      return child
    }
  }
  return null
}

function restoreHiddenLocalRegions(): void {
  if (typeof document === 'undefined') return
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(`[${FILTER_HIDDEN_ATTR}]`))) {
    el.removeAttribute(FILTER_HIDDEN_ATTR)
    el.style.removeProperty('display')
  }
}

export function mountSidebarRemoteProjects(
  controller: RemoteProjectsController,
  api: SshApi,
  metaCache?: SessionMetaCache,
): () => void {
  if (typeof document === 'undefined' || document.body === null) {
    return () => {}
  }

  let container: HTMLDivElement | null = null
  let root: Root | null = null
  const cache = metaCache ?? new SessionMetaCache(api)
  const ownsCache = metaCache === undefined
  let dialogContainer: HTMLDivElement | null = document.createElement('div')
  dialogContainer.setAttribute('data-dsh-ssh-dialog-host', '')
  dialogContainer.setAttribute('data-dsh-plugin', 'ssh')
  document.body.appendChild(dialogContainer)
  let dialogRoot: Root | null = createRoot(dialogContainer)
  dialogRoot.render(createElement(AddRemoteProjectDialogHost, { controller, api }))

  let disposed = false
  let scheduled = false

  const applyFilterLayout = (scrollport: HTMLElement): void => {
    const selected = controller.getSnapshot().selectedDevice
    const singleRemote = selected !== 'all' && selected !== 'local'
    const localRegion = findLocalRegion(scrollport, container)

    if (localRegion !== null) {
      if (singleRemote) {
        if (!localRegion.hasAttribute(FILTER_HIDDEN_ATTR)) {
          localRegion.setAttribute(FILTER_HIDDEN_ATTR, 'true')
        }
        if (localRegion.style.display !== 'none') {
          localRegion.style.display = 'none'
        }
      } else if (localRegion.hasAttribute(FILTER_HIDDEN_ATTR)) {
        localRegion.removeAttribute(FILTER_HIDDEN_ATTR)
        localRegion.style.removeProperty('display')
      }
    }

    if (container !== null) {
      if (selected === 'local') {
        container.style.display = 'none'
      } else {
        container.style.removeProperty('display')
        container.style.gridRow = singleRemote ? '4' : '5'
      }
    }
  }

  const ensureSeated = (): void => {
    if (disposed) return
    const scrollport = document.querySelector<HTMLElement>(SCROLLPORT_SELECTOR)
    if (scrollport === null) {
      restoreHiddenLocalRegions()
      if (container !== null && container.parentElement !== null) {
        container.parentElement.removeChild(container)
      }
      return
    }
    if (container === null) {
      container = document.createElement('div')
      container.setAttribute(SIDEBAR_REMOTE_PROJECTS_HOST_ATTR, '')
      container.setAttribute('data-dsh-plugin', 'ssh')
      // SidebarRoot's scrollport is a 3-column CSS Grid (panelList at 2/2, regionArea at 4/2).
      container.style.gridColumn = '2'
      container.style.gridRow = '5'
      container.style.minWidth = '0'
      root = createRoot(container)
      root.render(createElement(SidebarRemoteProjects, { controller, api, metaCache: cache }))
    }
    if (container.parentElement !== scrollport || scrollport.lastElementChild !== container) {
      scrollport.appendChild(container)
    }
    applyFilterLayout(scrollport)
  }

  const scheduleCheck = (): void => {
    if (disposed || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      ensureSeated()
    })
  }

  ensureSeated()

  const unsubscribeController = controller.subscribe(scheduleCheck)
  const observer = typeof MutationObserver !== 'undefined'
    ? new MutationObserver(scheduleCheck)
    : null
  observer?.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-sidebar-scrollport'],
  })

  return () => {
    disposed = true
    unsubscribeController()
    observer?.disconnect()
    restoreHiddenLocalRegions()
    if (root !== null) {
      const r = root
      root = null
      try { r.unmount() } catch { /* ignore unmount race */ }
    }
    if (container !== null) {
      container.remove()
      container = null
    }
    if (dialogRoot !== null) {
      const dr = dialogRoot
      dialogRoot = null
      try { dr.unmount() } catch { /* ignore unmount race */ }
    }
    if (dialogContainer !== null) {
      dialogContainer.remove()
      dialogContainer = null
    }
    if (ownsCache) cache.dispose()
  }
}
