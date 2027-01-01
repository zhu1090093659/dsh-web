export interface SidebarRightTabRecordLike {
  readonly id: string
  readonly kind: string
}

export interface SidebarRightOccurrenceLike {
  retain?(): () => void
  markDirty?(): () => void
}

export interface SidebarRightLifecycleFace {
  readonly mounted?: { getSnapshot(): string | undefined }
  focus?(tabId: string, options?: { readonly reveal?: boolean }): void
  closeIn?(sessionId: string, tabId: string): void
  registerCloseHandler?(kind: string, handler: (sessionId: string, tab: SidebarRightTabRecordLike) => void | false): () => void
  readonly tabDomain?: {
    occurrence(sessionId: string, tab: { readonly id: string }): SidebarRightOccurrenceLike
  }
}

export interface BrowserViewCloseEntry {
  active: boolean
  asking: boolean
  bypass: boolean
}

export function safeTabOccurrence(
  sidebar: SidebarRightLifecycleFace | undefined,
  sessionId: string | undefined,
  tabId: string | undefined,
): SidebarRightOccurrenceLike | undefined {
  if (sidebar === undefined || !sessionId || !tabId) return undefined
  if (typeof sidebar.tabDomain?.occurrence !== 'function') return undefined
  try {
    return sidebar.tabDomain.occurrence(sessionId, { id: tabId })
  } catch {
    return undefined
  }
}

/** True when the host sidebarRight tab occurrence supports retain and markDirty. */
export function supportsOccurrenceLifecycle(
  sidebar: SidebarRightLifecycleFace | undefined,
  sessionId: string | undefined,
  tabId: string | undefined,
): boolean {
  const occ = safeTabOccurrence(sidebar, sessionId, tabId)
  return typeof occ?.retain === 'function' && typeof occ?.markDirty === 'function'
}

export interface BrowserViewCloseGuard {
  setActive(sessionId: string, tabId: string, active: boolean): void
  isAsking(sessionId: string, tabId: string): boolean
  subscribe(listener: () => void): () => void
  shouldInterceptClose(sessionId: string, tabId: string): boolean
  dismiss(sessionId: string, tabId: string): void
  confirmClose(sessionId: string, tabId: string): void
  clearBypass(sessionId: string, tabId: string): void
  clear(sessionId: string, tabId: string): void
  clearAll(): void
}

export function createBrowserViewCloseGuard(): BrowserViewCloseGuard {
  const entries = new Map<string, BrowserViewCloseEntry>()
  const listeners = new Set<() => void>()
  const keyOf = (sessionId: string, tabId: string): string => `${sessionId}\0${tabId}`
  const emit = (): void => {
    for (const listener of [...listeners]) listener()
  }
  const ensure = (sessionId: string, tabId: string): BrowserViewCloseEntry => {
    const key = keyOf(sessionId, tabId)
    let entry = entries.get(key)
    if (entry === undefined) {
      entry = { active: false, asking: false, bypass: false }
      entries.set(key, entry)
    }
    return entry
  }

  return {
    setActive(sessionId, tabId, active) {
      const entry = ensure(sessionId, tabId)
      const changed = entry.active !== active || (!active && entry.asking)
      entry.active = active
      if (!active) {
        entry.asking = false
        entry.bypass = false
      }
      if (changed) emit()
    },
    isAsking(sessionId, tabId) {
      return entries.get(keyOf(sessionId, tabId))?.asking === true
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    shouldInterceptClose(sessionId, tabId) {
      const entry = entries.get(keyOf(sessionId, tabId))
      if (entry === undefined || !entry.active) return false
      if (entry.bypass) {
        entry.bypass = false
        entry.asking = false
        return false
      }
      if (!entry.asking) {
        entry.asking = true
        emit()
      }
      return true
    },
    dismiss(sessionId, tabId) {
      const entry = entries.get(keyOf(sessionId, tabId))
      if (entry === undefined || !entry.asking) return
      entry.asking = false
      emit()
    },
    confirmClose(sessionId, tabId) {
      const entry = ensure(sessionId, tabId)
      entry.asking = false
      entry.bypass = true
      emit()
    },
    clearBypass(sessionId, tabId) {
      const entry = entries.get(keyOf(sessionId, tabId))
      if (entry === undefined || !entry.bypass) return
      entry.bypass = false
    },
    clear(sessionId, tabId) {
      if (entries.delete(keyOf(sessionId, tabId))) emit()
    },
    clearAll() {
      if (entries.size === 0) return
      entries.clear()
      emit()
    },
  }
}
