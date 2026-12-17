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
import { SidebarRemoteProjects } from './SidebarRemoteProjects.tsx'

export const SIDEBAR_REMOTE_PROJECTS_HOST_ATTR = 'data-dsh-ssh-remote-projects-host'
const SCROLLPORT_SELECTOR = '[data-sidebar-scrollport]'

export function mountSidebarRemoteProjects(
  controller: RemoteProjectsController,
  api: SshApi,
): () => void {
  if (typeof document === 'undefined' || document.body === null) {
    return () => {}
  }

  let container: HTMLDivElement | null = null
  let root: Root | null = null
  let disposed = false
  let scheduled = false

  const ensureSeated = (): void => {
    if (disposed) return
    const scrollport = document.querySelector<HTMLElement>(SCROLLPORT_SELECTOR)
    if (scrollport === null) {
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
      root.render(createElement(SidebarRemoteProjects, { controller, api }))
    }
    if (container.parentElement !== scrollport || scrollport.lastElementChild !== container) {
      scrollport.appendChild(container)
    }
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
    observer?.disconnect()
    if (root !== null) {
      const r = root
      root = null
      try { r.unmount() } catch { /* ignore unmount race */ }
    }
    if (container !== null) {
      container.remove()
      container = null
    }
  }
}
