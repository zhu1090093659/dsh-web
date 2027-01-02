/**
 * Augments the official sidebar rows: session rows get an inline git branch
 * (plus the device in flat lists), and workspace headers name their device on
 * the right. Rows stay owned by the shell; this module only inserts one
 * shrinkable item next to the title.
 */

import { tt } from '../panel/helpers.ts'
import type { SessionMetaCache } from './session-meta.ts'
import {
  readSessionRowMetaMode,
  selectSessionRowMeta,
  sessionRowMetaShowsDevice,
  type SessionRowMetaPreference,
} from './session-row-meta.ts'
import { readRemoteSidebarViewState } from './workspace-view-state.ts'
import { localSessionWorkingDirectory } from '../../remote-projects/working-directory.ts'
import css from './remote-projects.module.css'

export interface LocalDeviceNamePreference {
  get(): boolean
  subscribe(listener: () => void): () => void
}

export interface WorkspaceDeviceScope {
  /** Whether local workspaces currently share the sidebar list with aggregated remote workspaces. */
  get(): boolean
  subscribe(listener: () => void): () => void
}

export interface LocalSessionMetaOptions {
  showLocalDeviceName?: LocalDeviceNamePreference
  sessionRowMeta?: SessionRowMetaPreference
  workspaceDeviceScope?: WorkspaceDeviceScope
}

interface SessionSummaryLike {
  cwd?: string
  displayTitle?: string
  projectionValues?: Readonly<Record<string, unknown>>
}

interface SessionsSnapshotLike {
  ids: readonly string[]
  byId: Record<string, SessionSummaryLike>
  projectionsBySession?: Readonly<Record<string, { values?: unknown } | undefined>>
}

interface SessionsFace {
  list: {
    getSnapshot(): SessionsSnapshotLike
    subscribe(listener: () => void): () => void
  }
}

const ROW_SELECTOR = '[data-row-key^="session:"][role="treeitem"]'
const WORKSPACE_ROW_SELECTOR = '[data-row-key^="workspace:"][role="treeitem"]'
const ROW_META_ATTR = 'data-dsh-ssh-session-meta-row'
const TITLE_ATTR = 'data-dsh-ssh-session-title'
const LINE_ATTR = 'data-dsh-ssh-session-meta-line'
const WORKSPACE_DEVICE_ATTR = 'data-dsh-ssh-workspace-device'

function resolveSessions(ctx: unknown): SessionsFace | undefined {
  const face = ctx as { get?: (name: string) => unknown; sessions?: unknown } | undefined
  const sessions = (face?.sessions ?? face?.get?.('sessions')) as SessionsFace | undefined
  return typeof sessions?.list?.getSnapshot === 'function' && typeof sessions.list.subscribe === 'function'
    ? sessions
    : undefined
}

function forgeBranch(projectionValues: Readonly<Record<string, unknown>> | undefined): string | null {
  const worktree = projectionValues?.sessionWorktree ?? projectionValues?.forgeWorktree
  if (worktree === null || typeof worktree !== 'object') return null
  const branch = (worktree as { branch?: unknown }).branch
  return typeof branch === 'string' && branch.trim() !== '' ? branch.trim() : null
}

// The official session row renders its title as the second direct child after the leading slot;
// prefer the child whose text matches the session summary and keep the positional fallback for rename edits.
function titleElement(row: HTMLElement, displayTitle: string | undefined): HTMLElement | null {
  const children = Array.from(row.children)
  if (displayTitle !== undefined && displayTitle.trim() !== '') {
    const wanted = displayTitle.trim()
    const match = children.find(child => child instanceof HTMLElement && (child.textContent ?? '').trim() === wanted)
    if (match instanceof HTMLElement) return match
  }
  const candidate = children[1]
  return candidate instanceof HTMLElement ? candidate : null
}

function svgIcon(symbolId: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '12')
  svg.setAttribute('height', '12')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('aria-hidden', 'true')
  const use = document.createElementNS(ns, 'use')
  use.setAttribute('href', `#${symbolId}`)
  svg.appendChild(use)
  return svg
}

function metaItem(symbolId: string, marker: string, text: string): HTMLSpanElement {
  const item = document.createElement('span')
  item.className = css.sessionMetaItem
  item.title = text
  item.setAttribute(marker, '')
  item.appendChild(svgIcon(symbolId))
  const label = document.createElement('span')
  label.className = css.sessionMetaText
  label.textContent = text
  item.appendChild(label)
  return item
}

function clearWorkspaceRow(row: HTMLElement): void {
  row.querySelector(`:scope > [${WORKSPACE_DEVICE_ATTR}]`)?.remove()
}

function updateWorkspaceRow(row: HTMLElement, label: string, tooltip: string): void {
  let badge = row.querySelector<HTMLElement>(`:scope > [${WORKSPACE_DEVICE_ATTR}]`)
  if (badge === null) {
    badge = document.createElement('span')
    badge.className = `${css.workspaceDevice} ${css.workspaceDeviceLocal}`
    badge.setAttribute(WORKSPACE_DEVICE_ATTR, 'local')
    // The workspace label sits right before the trailing action strip, which is the row's last child.
    const actions = row.lastElementChild
    if (actions !== null && row.children.length > 1) row.insertBefore(badge, actions)
    else row.appendChild(badge)
  }
  const signature = `${label}\0${tooltip}`
  if (badge.dataset.deviceSignature === signature) return
  badge.dataset.deviceSignature = signature
  badge.title = tooltip
  const text = document.createElement('span')
  text.className = css.workspaceDeviceText
  text.textContent = label
  badge.replaceChildren(svgIcon('dsw-icon-window-outline-regular'), text)
}

function clearRow(row: HTMLElement): void {
  row.removeAttribute(ROW_META_ATTR)
  row.querySelector(`:scope > [${LINE_ATTR}]`)?.remove()
  row.querySelector(`:scope > [${TITLE_ATTR}]`)?.removeAttribute(TITLE_ATTR)
}

function updateRow(row: HTMLElement, branch: string | null, device: string | undefined, displayTitle: string | undefined): void {
  if (branch === null && device === undefined) {
    clearRow(row)
    return
  }
  row.setAttribute(ROW_META_ATTR, '1')
  const title = titleElement(row, displayTitle)
  if (title !== null) title.setAttribute(TITLE_ATTR, '1')
  let line = row.querySelector<HTMLElement>(`:scope > [${LINE_ATTR}]`)
  if (line === null) {
    line = document.createElement('span')
    line.className = `${css.sessionMetaLine} ${css.sessionMetaLocal}`
    line.setAttribute(LINE_ATTR, '')
    line.setAttribute('aria-hidden', 'true')
    if (title !== null) title.after(line)
    else row.appendChild(line)
  }
  const signature = `${branch ?? ''}\0${device ?? ''}`
  if (line.dataset.metaSignature === signature) return
  line.dataset.metaSignature = signature
  const children: Node[] = []
  if (branch !== null && branch !== '') {
    children.push(metaItem('dsw-icon-branch-outline-regular', 'data-ssh-session-branch', branch))
  }
  if (device !== undefined && device !== '') {
    children.push(metaItem('dsw-icon-window-outline-regular', 'data-ssh-session-device', device))
  }
  line.replaceChildren(...children)
}

export function mountLocalSessionMeta(
  ctx: unknown,
  cache: SessionMetaCache,
  options: LocalSessionMetaOptions = {},
): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}
  let disposed = false
  let scheduled = false
  let sessions: SessionsFace | undefined
  let unsubscribeSessions: (() => void) | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null

  const schedule = (): void => {
    if (disposed || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      reconcile()
    })
  }

  const reconcile = (): void => {
    if (disposed) return
    if (sessions === undefined) {
      sessions = resolveSessions(ctx)
      if (sessions === undefined) {
        if (retryTimer === null) {
          retryTimer = setTimeout(() => { retryTimer = null; schedule() }, 1500)
        }
        return
      }
      unsubscribeSessions = sessions.list.subscribe(schedule)
    }
    if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null }
    const snapshot = sessions.list.getSnapshot()
    const cwds = new Set<string>()
    for (const id of snapshot.ids) {
      const cwd = localSessionWorkingDirectory(snapshot.byId[id], snapshot.projectionsBySession?.[id]?.values)
      if (typeof cwd === 'string' && /^(?:\/|[A-Za-z]:[\\/])/.test(cwd)) cwds.add(cwd)
    }
    if (cwds.size > 0) cache.request(undefined, [...cwds])
    const showLocalDeviceName = options.showLocalDeviceName?.get() === true
    const sessionRowMetaMode = readSessionRowMetaMode(options.sessionRowMeta)
    const flatList = readRemoteSidebarViewState().groupBy === 'flat'

    for (const element of Array.from(document.querySelectorAll<HTMLElement>(ROW_SELECTOR))) {
      if (element.closest('[data-sidebar-scrollport]') === null) continue
      const rowKey = element.getAttribute('data-row-key') ?? ''
      const id = rowKey.slice('session:'.length)
      const summary = snapshot.byId[id]
      const cwd = localSessionWorkingDirectory(summary, snapshot.projectionsBySession?.[id]?.values)
      if (summary === undefined || typeof cwd !== 'string' || cwd === '') {
        clearRow(element)
        continue
      }
      const entry = cache.get(undefined, cwd)
      const visibleMeta = selectSessionRowMeta(sessionRowMetaMode, {
        branch: forgeBranch(summary.projectionValues) ?? entry?.branch ?? null,
        device: flatList && showLocalDeviceName ? entry?.device : undefined,
      })
      updateRow(element, visibleMeta.branch, visibleMeta.device, summary.displayTitle)
    }

    const mixedDevices = options.workspaceDeviceScope?.get() === true
    const showWorkspaceDevice = sessionRowMetaShowsDevice(sessionRowMetaMode) && (mixedDevices || showLocalDeviceName)
    const localLabel = tt('projects.device.local')
    const hostname = cache.localDeviceName()
    const workspaceLabel = showLocalDeviceName && hostname !== undefined ? hostname : localLabel
    const workspaceTooltip = hostname !== undefined && hostname !== workspaceLabel ? `${localLabel} · ${hostname}` : workspaceLabel
    for (const element of Array.from(document.querySelectorAll<HTMLElement>(WORKSPACE_ROW_SELECTOR))) {
      if (element.closest('[data-sidebar-scrollport]') === null) continue
      if (showWorkspaceDevice) updateWorkspaceRow(element, workspaceLabel, workspaceTooltip)
      else clearWorkspaceRow(element)
    }
  }

  const observer = new MutationObserver(schedule)
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-row-key'],
  })
  const onResize = (): void => { schedule() }
  window.addEventListener('resize', onResize)
  const unsubscribeMeta = cache.subscribe(schedule)
  const unsubscribeDeviceName = options.showLocalDeviceName?.subscribe(schedule) ?? (() => {})
  const unsubscribeSessionRowMeta = options.sessionRowMeta?.subscribe(schedule) ?? (() => {})
  const unsubscribeWorkspaceDeviceScope = options.workspaceDeviceScope?.subscribe(schedule) ?? (() => {})

  schedule()

  return () => {
    disposed = true
    observer.disconnect()
    window.removeEventListener('resize', onResize)
    unsubscribeMeta()
    unsubscribeDeviceName()
    unsubscribeSessionRowMeta()
    unsubscribeWorkspaceDeviceScope()
    unsubscribeSessions?.()
    if (retryTimer !== null) clearTimeout(retryTimer)
    for (const line of Array.from(document.querySelectorAll(`[${LINE_ATTR}]`))) line.remove()
    for (const title of Array.from(document.querySelectorAll(`[${TITLE_ATTR}]`))) title.removeAttribute(TITLE_ATTR)
    for (const badge of Array.from(document.querySelectorAll(`[${WORKSPACE_DEVICE_ATTR}]`))) badge.remove()
    for (const row of Array.from(document.querySelectorAll(`[${ROW_META_ATTR}]`))) {
      row.removeAttribute(ROW_META_ATTR)
    }
  }
}
