/**
 * Seats the aggregated remote workspaces inside the shell's official
 * Workspaces list (`[data-sidebar-list-area]` tree) so local and remote
 * workspaces render as one list. Falls back to the sidebar scrollport when
 * no official list exists (shell variations and tests). Detaches while the
 * sidebar collapses or the shell shows search results.
 *
 * Why DOM seating remains on alpha.2: the native sidebar slot tree offers only
 * `sidebar.workspaces` (`single`, occupied by ui-workspace's WorkspaceBrowser)
 * and row-internal seats (`sidebar.workspaces.header.action`,
 * `sidebar.session.row.leading/trailing/hover/action`); `sidebar.session.action`
 * is an HOC around the New Session button only. There is no list-level slot for
 * external workspace groups or external row filtering, and replacing
 * `sidebar.workspaces` wholesale would drop WorkspaceBrowser, which cannot be
 * value-imported under the browser bundle purity rule. So this module only
 * touches stable `data-*` / `role` hooks (never hashed CSS-module classes),
 * hides duplicate local mirror rows and filter-out rows without moving
 * React-owned nodes, and leaves flat recency interleaving to CSS flex order.
 */

import { createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SshApi } from '../api.ts'
import type { RemoteProjectsController } from './controller.ts'
import { AddRemoteProjectDialogHost, SidebarRemoteProjects } from './SidebarRemoteProjects.tsx'
import { RemoteSessionDialogsHost, registerRemoteSessionMenus, resolveContextMenus } from './session-row-actions.tsx'
import { SessionMetaCache } from './session-meta.ts'
import type { SessionRowMetaPreference } from './session-row-meta.ts'
import {
  resolveSidebarFlatOrderSources,
  SidebarFlatOrderApplier,
  type SidebarFlatOrderSources,
} from './sidebar-flat-order.ts'
import { RemoteSidebarViewStore } from './workspace-view-state.ts'

export const SIDEBAR_REMOTE_PROJECTS_HOST_ATTR = 'data-dsh-ssh-remote-projects-host'
const SCROLLPORT_SELECTOR = '[data-sidebar-scrollport]'
const LIST_AREA_SELECTOR = '[data-sidebar-list-area]'
const FILTER_HIDDEN_ATTR = 'data-dsh-ssh-hidden-by-filter'
const HIDDEN_LOCAL_ROW_ATTR = 'data-dsh-ssh-hidden-local-row'
const HIDDEN_MIRROR_ROW_ATTR = 'data-dsh-ssh-hidden-mirror-row'

function findOfficialTree(): HTMLElement | null {
  const area = document.querySelector<HTMLElement>(LIST_AREA_SELECTOR)
  if (area === null) return null
  // Official FlatList/SessionTree renders HoverCardGroup > [role=tree]; SearchResults adds one extra wrapper level.
  return area.querySelector<HTMLElement>(':scope > * > [role="tree"]')
}

function findLocalRegion(scrollport: HTMLElement, exclude: HTMLElement | null): HTMLElement | null {
  for (const child of Array.from(scrollport.children)) {
    if (child === exclude || !(child instanceof HTMLElement)) continue
    if (
      child.matches('[data-slot="sidebar.workspaces"], [data-dsh-slot="sidebar.region"]')
      || child.querySelector('[data-slot="sidebar.workspaces"], [data-sidebar-list-area], [data-dsh-slot="sidebar.region"]') !== null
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
  ctx?: unknown,
  sessionRowMeta?: SessionRowMetaPreference,
): () => void {
  if (typeof document === 'undefined' || document.body === null) {
    return () => {}
  }

  let container: HTMLDivElement | null = null
  let root: Root | null = null
  const cache = metaCache ?? new SessionMetaCache(api)
  const ownsCache = metaCache === undefined
  const viewStore = new RemoteSidebarViewStore()
  const flatOrder = new SidebarFlatOrderApplier()
  let dialogContainer: HTMLDivElement | null = document.createElement('div')
  dialogContainer.setAttribute('data-dsh-ssh-dialog-host', '')
  dialogContainer.setAttribute('data-dsh-plugin', 'ssh')
  document.body.appendChild(dialogContainer)
  let dialogRoot: Root | null = createRoot(dialogContainer)
  const menus = resolveContextMenus(ctx)
  dialogRoot.render(createElement(Fragment, null,
    createElement(AddRemoteProjectDialogHost, { controller, api }),
    createElement(RemoteSessionDialogsHost, { controller, ctx, menus }),
  ))

  const disposeMenus = menus !== undefined ? registerRemoteSessionMenus(ctx, menus, controller) : undefined
  let disposed = false
  let scheduled = false
  let seatedTree: HTMLElement | null = null
  let hiddenLocalRows = new Set<HTMLElement>()
  let hiddenMirrorRows = new Set<HTMLElement>()
  let sessionsSubscribed = false
  let workspacesSubscribed = false
  const localUnsubscribes: Array<() => void> = []

  const subscribeLocalSources = (sources: SidebarFlatOrderSources): void => {
    if (!sessionsSubscribed && typeof sources.sessions?.list?.subscribe === 'function') {
      try {
        const unsubscribe = sources.sessions.list.subscribe(scheduleCheck)
        if (typeof unsubscribe === 'function') localUnsubscribes.push(unsubscribe)
        sessionsSubscribed = true
      } catch {
        // Local sessions unavailable yet; retry on the next scheduled check.
      }
    }
    if (!workspacesSubscribed && typeof sources.workspaces?.list?.subscribe === 'function') {
      try {
        const unsubscribe = sources.workspaces.list.subscribe(scheduleCheck)
        if (typeof unsubscribe === 'function') localUnsubscribes.push(unsubscribe)
        workspacesSubscribed = true
      } catch {
        // Workspace state unavailable yet; retry on the next scheduled check.
      }
    }
  }

  const restoreHiddenLocalRows = (): void => {
    for (const row of hiddenLocalRows) {
      row.removeAttribute(HIDDEN_LOCAL_ROW_ATTR)
      row.style.removeProperty('display')
    }
    hiddenLocalRows = new Set()
  }

  const restoreHiddenMirrorRows = (): void => {
    for (const row of hiddenMirrorRows) {
      row.removeAttribute(HIDDEN_MIRROR_ROW_ATTR)
      if (!row.hasAttribute(HIDDEN_LOCAL_ROW_ATTR) && !row.hasAttribute(FILTER_HIDDEN_ATTR)) {
        row.style.removeProperty('display')
      }
    }
    hiddenMirrorRows = new Set()
  }

  const applyMirrorRowHiding = (tree: HTMLElement | null): void => {
    restoreHiddenMirrorRows()
    if (tree === null) return
    const mirrorIds = controller.getSnapshot().mirrorSessionIds
    if (mirrorIds.size === 0) return
    for (const row of Array.from(tree.querySelectorAll<HTMLElement>('[data-row-key]'))) {
      const rowKey = row.getAttribute('data-row-key')
      if (rowKey === null || !rowKey.startsWith('session:')) continue
      if (!mirrorIds.has(rowKey.slice('session:'.length))) continue
      if (!row.hasAttribute(HIDDEN_MIRROR_ROW_ATTR)) row.setAttribute(HIDDEN_MIRROR_ROW_ATTR, 'true')
      if (row.style.display !== 'none') row.style.display = 'none'
      hiddenMirrorRows.add(row)
    }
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
    applyMirrorRowHiding(tree)
  }

  const ensureSeated = (): void => {
    if (disposed) return
    const scrollport = document.querySelector<HTMLElement>(SCROLLPORT_SELECTOR)
    const tree = scrollport === null ? null : findOfficialTree()
    const listArea = scrollport === null ? null : document.querySelector<HTMLElement>(LIST_AREA_SELECTOR)
    // Search results replace the workspace list; keep our rows out of that surface.
    if (scrollport === null || (tree === null && listArea !== null)) {
      restoreHiddenLocalRows()
      restoreHiddenMirrorRows()
      restoreHiddenLocalRegions()
      flatOrder.clear()
      if (container !== null && container.parentElement !== null) {
        container.parentElement.removeChild(container)
      }
      return
    }
    if (seatedTree !== tree) {
      restoreHiddenLocalRows()
      restoreHiddenMirrorRows()
      restoreHiddenLocalRegions()
      flatOrder.clear()
      seatedTree = tree
    }
    if (container === null) {
      container = document.createElement('div')
      container.setAttribute(SIDEBAR_REMOTE_PROJECTS_HOST_ATTR, '')
      container.setAttribute('data-dsh-plugin', 'ssh')
      container.style.minWidth = '0'
      root = createRoot(container)
      root.render(createElement(SidebarRemoteProjects, { controller, api, metaCache: cache, viewStore, sessionRowMeta, ctx, contextMenus: menus }))
    }
    const target = tree ?? scrollport
    if (container.parentElement !== target) {
      target.appendChild(container)
    }
    applyFilterLayout(tree, scrollport)
    const sources = resolveSidebarFlatOrderSources(ctx)
    subscribeLocalSources(sources)
    if (tree === null) {
      flatOrder.clear()
    } else {
      const view = viewStore.getSnapshot()
      const selected = controller.getSnapshot().selectedDevice
      flatOrder.apply(
        tree,
        container,
        view.groupBy === 'flat' && view.orderBy === 'updated' && selected === 'all',
        sources,
      )
    }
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
    disposeMenus?.()
    for (const unsubscribe of localUnsubscribes.splice(0)) {
      try { unsubscribe() } catch { /* ignore local listener teardown races */ }
    }
    flatOrder.clear()
    restoreHiddenLocalRows()
    restoreHiddenMirrorRows()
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
