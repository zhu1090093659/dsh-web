/**
 * Augments the official sidebar session rows with inline git branch and
 * optional device labels. Rows stay owned by the shell; this module only
 * appends one shrinkable aria-hidden item after the title.
 */

import type { SessionMetaCache } from './session-meta.ts'
import {
  readSessionRowMetaMode,
  selectSessionRowMeta,
  type SessionRowMetaPreference,
} from './session-row-meta.ts'
import css from './remote-projects.module.css'

export interface LocalDeviceNamePreference {
  get(): boolean
  subscribe(listener: () => void): () => void
}

export interface LocalSessionMetaOptions {
  showLocalDeviceName?: LocalDeviceNamePreference
  sessionRowMeta?: SessionRowMetaPreference
}

interface SessionSummaryLike {
  cwd?: string
  projectionValues?: Readonly<Record<string, unknown>>
}

interface SessionsSnapshotLike {
  ids: readonly string[]
  byId: Record<string, SessionSummaryLike>
}

interface SessionsFace {
  list: {
    getSnapshot(): SessionsSnapshotLike
    subscribe(listener: () => void): () => void
  }
}

const ROW_SELECTOR = '[data-row-key^="session:"]'
const ROW_META_ATTR = 'data-dsh-ssh-session-meta-row'
const LINE_ATTR = 'data-dsh-ssh-session-meta-line'

function resolveSessions(ctx: unknown): SessionsFace | undefined {
  const face = ctx as { get?: (name: string) => unknown; sessions?: unknown } | undefined
  const sessions = (face?.sessions ?? face?.get?.('sessions')) as SessionsFace | undefined
  return typeof sessions?.list?.getSnapshot === 'function' && typeof sessions.list.subscribe === 'function'
    ? sessions
    : undefined
}

function forgeBranch(projectionValues: Readonly<Record<string, unknown>> | undefined): string | null {
  const worktree = projectionValues?.forgeWorktree
  if (worktree === null || typeof worktree !== 'object') return null
  const branch = (worktree as { branch?: unknown }).branch
  return typeof branch === 'string' && branch.trim() !== '' ? branch.trim() : null
}

function isSessionRow(element: Element): element is HTMLElement {
  if (!(element instanceof HTMLElement)) return false
  if (element.getAttribute('aria-selected') === null) return false
  return /(?:^|\s)[A-Za-z0-9_-]*_sessionRow(?:\s|$)/.test(element.className)
}

function titleElement(row: HTMLElement): HTMLElement | null {
  for (const child of Array.from(row.children)) {
    if (!(child instanceof HTMLElement)) continue
    if (/(?:^|\s)[A-Za-z0-9_-]*_title(?:\s|$)/.test(child.className)) return child
  }
  return null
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
  item.setAttribute(marker, '')
  item.appendChild(svgIcon(symbolId))
  const label = document.createElement('span')
  label.className = css.sessionMetaText
  label.textContent = text
  item.appendChild(label)
  return item
}

function clearRow(row: HTMLElement): void {
  row.removeAttribute(ROW_META_ATTR)
  row.querySelector(`:scope > [${LINE_ATTR}]`)?.remove()
}

function updateRow(row: HTMLElement, branch: string | null, device: string | undefined): void {
  if (branch === null && device === undefined) {
    clearRow(row)
    return
  }
  row.setAttribute(ROW_META_ATTR, '1')
  const title = titleElement(row)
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
      const cwd = snapshot.byId[id]?.cwd
      if (typeof cwd === 'string' && /^(?:\/|[A-Za-z]:[\\/])/.test(cwd)) cwds.add(cwd)
    }
    if (cwds.size > 0) cache.request(undefined, [...cwds])
    const showLocalDeviceName = options.showLocalDeviceName?.get() === true
    const sessionRowMetaMode = readSessionRowMetaMode(options.sessionRowMeta)

    for (const element of Array.from(document.querySelectorAll(ROW_SELECTOR))) {
      if (!isSessionRow(element)) continue
      if (element.closest('[data-sidebar-scrollport]') === null) continue
      const rowKey = element.getAttribute('data-row-key') ?? ''
      const id = rowKey.slice('session:'.length)
      const summary = snapshot.byId[id]
      const cwd = summary?.cwd
      if (summary === undefined || typeof cwd !== 'string' || cwd === '') {
        clearRow(element)
        continue
      }
      const entry = cache.get(undefined, cwd)
      const visibleMeta = selectSessionRowMeta(sessionRowMetaMode, {
        branch: forgeBranch(summary.projectionValues) ?? entry?.branch ?? null,
        device: showLocalDeviceName ? entry?.device : undefined,
      })
      updateRow(element, visibleMeta.branch, visibleMeta.device)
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

  schedule()

  return () => {
    disposed = true
    observer.disconnect()
    window.removeEventListener('resize', onResize)
    unsubscribeMeta()
    unsubscribeDeviceName()
    unsubscribeSessionRowMeta()
    unsubscribeSessions?.()
    if (retryTimer !== null) clearTimeout(retryTimer)
    for (const line of Array.from(document.querySelectorAll(`[${LINE_ATTR}]`))) line.remove()
    for (const row of Array.from(document.querySelectorAll(`[${ROW_META_ATTR}]`))) {
      row.removeAttribute(ROW_META_ATTR)
    }
  }
}
