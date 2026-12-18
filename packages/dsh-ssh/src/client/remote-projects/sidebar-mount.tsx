/**
 * Seats the aggregated remote workspaces inside the shell's official
 * Workspaces list (`[data-sidebar-list-area]` tree) so local and remote
 * workspaces render as one list. Falls back to the sidebar scrollport when
 * no official list exists (shell variations and tests). Detaches while the
 * sidebar collapses or the shell shows search results.
 */

import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SshApi } from '../api.ts'
import type { RemoteProjectsController } from './controller.ts'
import { AddRemoteProjectDialogHost, SidebarRemoteProjects } from './SidebarRemoteProjects.tsx'
import { SessionMetaCache } from './session-meta.ts'
import { RemoteSidebarViewStore } from './workspace-view-state.ts'

export const SIDEBAR_REMOTE_PROJECTS_HOST_ATTR = 'data-dsh-ssh-remote-projects-host'
const SCROLLPORT_SELECTOR = '[data-sidebar-scrollport]'
const LIST_AREA_SELECTOR = '[data-sidebar-list-area]'
const FILTER_HIDDEN_ATTR = 'data-dsh-ssh-hidden-by-filter'
const HIDDEN_LOCAL_ROW_ATTR = 'data-dsh-ssh-hidden-local-row'

function findOfficialTree(): HTMLElement | null {
  const area = document.querySelector<HTMLElement>(LIST_AREA_SELECTOR)
  if (area === null) return null
  const trees = Array.from(area.querySelectorAll<HTMLElement>('[role="tree"]'))
    .filter(tree => !/(?:^|\s)[A-Za-z0-9_-]*_searchTree(?:\s|$)/.test(tree.className))
  for (const tree of trees) {
    const parent = tree.parentElement
    if (parent !== null && /(?:^|\s)[A-Za-z0-9_-]*_treeBody(?:\s|$)/.test(parent.className)) return tree
  }
  return trees[0] ?? null
}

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
  const viewStore = new RemoteSidebarViewStore()
  let dialogContainer: HTMLDivElement | null = document.createElement('div')
  dialogContainer.setAttribute('data-dsh-ssh-dialog-host', '')
  dialogContainer.setAttribute('data-dsh-plugin', 'ssh')
  document.body.appendChild(dialogContainer)
  let dialogRoot: Root | null = createRoot(dialogContainer)
  dialogRoot.render(createElement(AddRemoteProjectDialogHost, { controller, api }))

  let disposed = false
  let scheduled = false
  let seatedTree: HTMLElement | null = null
  let hiddenLocalRows = new Set<HTMLElement>()

  const restoreHiddenLocalRows = (): void => {
    for (const row of hiddenLocalRows) {
      row.removeAttribute(HIDDEN_LOCAL_ROW_ATTR)
      row.style.removeProperty('display')
    }
    hiddenLocalRows = new Set()
  }

  const applyFilterLayout = (tree: HTMLElement | null, scrollport: HTMLElement): void => {
    const selected = controller.getSnapshot().selectedDevice
    const singleRemote = selected !== 'all' && selected !== 'local'
    if (!singleRemote) {
      restoreHiddenLocalRows()
      restoreHiddenLocalRegions()
    }
    if (tree !== null) {
      if (singleRemote) {
        for (const child of Array.from(tree.children)) {
          if (!(child instanceof HTMLElement) || child === container) continue
          if (!child.hasAttribute(HIDDEN_LOCAL_ROW_ATTR)) child.setAttribute(HIDDEN_LOCAL_ROW_ATTR, 'true')
          if (child.style.display !== 'none') child.style.display = 'none'
          hiddenLocalRows.add(child)
        }
      }
    } else {
      // Fallback seat (no official list tree): hide the sibling local region instead.
      const localRegion = findLocalRegion(scrollport, container)
      if (localRegion !== null) {
        if (singleRemote) {
          if (!localRegion.hasAttribute(FILTER_HIDDEN_ATTR)) localRegion.setAttribute(FILTER_HIDDEN_ATTR, 'true')
          if (localRegion.style.display !== 'none') localRegion.style.display = 'none'
        } else {
          localRegion.removeAttribute(FILTER_HIDDEN_ATTR)
          localRegion.style.removeProperty('display')
        }
      }
    }
    if (container !== null) {
      container.style.display = selected === 'local' ? 'none' : 'contents'
    }
  }

  const ensureSeated = (): void => {
    if (disposed) return
    const scrollport = document.querySelector<HTMLElement>(SCROLLPORT_SELECTOR)
    if (scrollport === null) {
      restoreHiddenLocalRows()
      restoreHiddenLocalRegions()
      if (container !== null && container.parentElement !== null) {
        container.parentElement.removeChild(container)
      }
      return
    }
    const tree = findOfficialTree()
    const listArea = document.querySelector<HTMLElement>(LIST_AREA_SELECTOR)
    // Search results replace the workspace list; keep our rows out of that surface.
    if (tree === null && listArea !== null) {
      restoreHiddenLocalRows()
      restoreHiddenLocalRegions()
      if (container !== null && container.parentElement !== null) {
        container.parentElement.removeChild(container)
      }
      return
    }
    if (seatedTree !== tree) {
      restoreHiddenLocalRows()
      restoreHiddenLocalRegions()
      seatedTree = tree
    }
    if (container === null) {
      container = document.createElement('div')
      container.setAttribute(SIDEBAR_REMOTE_PROJECTS_HOST_ATTR, '')
      container.setAttribute('data-dsh-plugin', 'ssh')
      container.style.minWidth = '0'
      root = createRoot(container)
      root.render(createElement(SidebarRemoteProjects, { controller, api, metaCache: cache, viewStore }))
    }
    const target = tree ?? scrollport
    if (container.parentElement !== target || target.lastElementChild !== container) {
      target.appendChild(container)
    }
    applyFilterLayout(tree, scrollport)
  }

  const scheduleCheck = (): void => {
    if (disposed || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      viewStore.refresh()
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
    attributeFilter: ['data-sidebar-scrollport', 'data-sidebar-list-area'],
  })

  return () => {
    disposed = true
    unsubscribeController()
    observer?.disconnect()
    restoreHiddenLocalRows()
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
