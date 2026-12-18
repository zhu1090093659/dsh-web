/**
 * Reconciles the shell's flat "In one list" recency order with remote rows
 * mounted beside it. Local and remote rows stay owned by their renderers;
 * this module only assigns CSS flex order values so both sources interleave
 * globally without moving React-owned DOM nodes.
 */

export const SIDEBAR_FLAT_ORDER_ATTR = 'data-dsh-ssh-unified-flat-order'

const SESSION_ROW_PREFIX = 'session:'

export interface SidebarFlatOrderSessionsSource {
  list?: {
    getSnapshot?(): {
      byId?: Readonly<Record<string, { updatedAt?: number; blank?: boolean } | undefined>>
    } | undefined
    subscribe?(listener: () => void): (() => void) | void
  }
}

export interface SidebarFlatOrderWorkspacesSource {
  list?: {
    getSnapshot?(): {
      archivedSessionIds?: readonly string[]
      pinnedSessionIds?: readonly string[]
    } | undefined
    subscribe?(listener: () => void): (() => void) | void
  }
}

export interface SidebarFlatOrderSources {
  readonly sessions?: SidebarFlatOrderSessionsSource
  readonly workspaces?: SidebarFlatOrderWorkspacesSource
}

export interface SidebarFlatOrderFact {
  readonly key: string
  readonly id: string
  readonly updatedAt: number
  readonly blank: boolean
  readonly pinned: boolean
  readonly archived: boolean
}

export function compareSidebarFlatOrder(a: SidebarFlatOrderFact, b: SidebarFlatOrderFact): number {
  const sectionA = flatSectionRank(a)
  const sectionB = flatSectionRank(b)
  if (sectionA !== sectionB) return sectionA - sectionB
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
  if (a.id !== b.id) return a.id < b.id ? -1 : 1
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

function flatSectionRank(fact: SidebarFlatOrderFact): number {
  if (fact.blank) return 0
  if (!fact.archived && fact.pinned) return 1
  return 2
}

function readContextService(ctx: unknown, name: string): unknown {
  if (ctx === null || typeof ctx !== 'object') return undefined
  const face = ctx as { get?: (service: string) => unknown } & Record<string, unknown>
  try {
    if (typeof face.get === 'function') {
      const value = face.get(name)
      if (value !== undefined && value !== null) return value
    }
  } catch {
    // Service not currently provided or not declared in inject; try direct access below.
  }
  try {
    return face[name]
  } catch {
    return undefined
  }
}

export function resolveSidebarFlatOrderSources(ctx: unknown): SidebarFlatOrderSources {
  const sessions = readContextService(ctx, 'sessions')
  const workspaces = readContextService(ctx, 'workspaces')
  return {
    ...(sessions !== undefined ? { sessions: sessions as SidebarFlatOrderSessionsSource } : {}),
    ...(workspaces !== undefined ? { workspaces: workspaces as SidebarFlatOrderWorkspacesSource } : {}),
  }
}

function readSnapshot<T>(source: { getSnapshot?(): T } | undefined): T | undefined {
  try {
    return source?.getSnapshot?.()
  } catch {
    return undefined
  }
}

interface FlatRowFact extends SidebarFlatOrderFact {
  readonly element: HTMLElement
  readonly isLocal: boolean
}

export class SidebarFlatOrderApplier {
  private tree: HTMLElement | null = null
  private container: HTMLElement | null = null
  private applied = new Set<HTMLElement>()

  apply(
    tree: HTMLElement,
    container: HTMLElement | null,
    active: boolean,
    sources: SidebarFlatOrderSources,
  ): void {
    if (this.tree !== null && (this.tree !== tree || this.container !== container || !active)) {
      this.clear()
    }
    if (!active || container === null) return

    const localRows: Array<{ element: HTMLElement; id: string }> = []
    for (const child of Array.from(tree.children)) {
      if (!(child instanceof HTMLElement) || child === container) continue
      const row = child.matches('[data-row-key]')
        ? child
        : child.querySelector<HTMLElement>('[data-row-key]')
      if (row === null) continue
      if (row !== child && child.querySelectorAll('[data-row-key]').length !== 1) continue
      const rowKey = row.getAttribute('data-row-key')
      if (rowKey === null || !rowKey.startsWith(SESSION_ROW_PREFIX)) continue
      localRows.push({ element: child, id: rowKey.slice(SESSION_ROW_PREFIX.length) })
    }
    const remoteRows = Array.from(container.querySelectorAll<HTMLElement>('[data-ssh-remote-session]'))
    if (localRows.length === 0 || remoteRows.length === 0) {
      this.clear()
      return
    }

    const sessionSnapshot = readSnapshot(sources.sessions?.list)
    const workspaceSnapshot = readSnapshot(sources.workspaces?.list)
    const byId = sessionSnapshot?.byId ?? {}
    const pinnedIds = new Set(workspaceSnapshot?.pinnedSessionIds ?? [])
    const archivedIds = new Set(workspaceSnapshot?.archivedSessionIds ?? [])

    const facts: FlatRowFact[] = []
    for (const row of localRows) {
      const summary = byId[row.id]
      const updatedAt = typeof summary?.updatedAt === 'number' && Number.isFinite(summary.updatedAt)
        ? summary.updatedAt
        : 0
      facts.push({
        element: row.element,
        isLocal: true,
        key: `local:${row.id}`,
        id: row.id,
        updatedAt,
        blank: summary?.blank === true,
        pinned: pinnedIds.has(row.id),
        archived: archivedIds.has(row.id),
      })
    }
    for (const element of remoteRows) {
      const key = element.getAttribute('data-ssh-remote-session') ?? ''
      const separator = key.lastIndexOf(':')
      const id = separator >= 0 ? key.slice(separator + 1) : key
      const parsedUpdatedAt = Number(element.getAttribute('data-ssh-session-updated-at') ?? '')
      facts.push({
        element,
        isLocal: false,
        key: `remote:${key}`,
        id,
        updatedAt: Number.isFinite(parsedUpdatedAt) ? parsedUpdatedAt : 0,
        blank: element.hasAttribute('data-ssh-session-blank'),
        pinned: element.hasAttribute('data-ssh-session-pinned'),
        archived: element.hasAttribute('data-archived'),
      })
    }

    facts.sort(compareSidebarFlatOrder)
    for (const element of this.applied) {
      element.style.removeProperty('order')
      element.style.removeProperty('flex')
      element.style.removeProperty('margin-top')
    }
    this.applied.clear()
    tree.setAttribute(SIDEBAR_FLAT_ORDER_ATTR, 'updated')
    tree.style.display = 'flex'
    tree.style.flexDirection = 'column'
    tree.style.gap = '2px'
    facts.forEach((fact, index) => {
      fact.element.style.order = String(index + 1)
      fact.element.style.flex = 'none'
      if (fact.isLocal) fact.element.style.marginTop = '0px'
      this.applied.add(fact.element)
    })
    this.tree = tree
    this.container = container
  }

  clear(): void {
    const tree = this.tree
    this.tree = null
    this.container = null
    for (const element of this.applied) {
      element.style.removeProperty('order')
      element.style.removeProperty('flex')
      element.style.removeProperty('margin-top')
    }
    this.applied.clear()
    if (tree !== null) {
      tree.removeAttribute(SIDEBAR_FLAT_ORDER_ATTR)
      tree.style.removeProperty('display')
      tree.style.removeProperty('flex-direction')
      tree.style.removeProperty('gap')
    }
  }
}
