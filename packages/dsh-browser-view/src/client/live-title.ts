export interface BrowserViewLiveTitleStore {
  get(sessionId: string | undefined): string | undefined
  set(sessionId: string | undefined, title: string | undefined): void
  subscribe(listener: () => void): () => void
}

export function createLiveTitleStore(): BrowserViewLiveTitleStore {
  const titles = new Map<string, string>()
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }
  return {
    get(sessionId: string | undefined): string | undefined {
      return sessionId === undefined ? undefined : titles.get(sessionId)
    },
    set(sessionId: string | undefined, title: string | undefined): void {
      if (sessionId === undefined) return
      const current = titles.get(sessionId)
      if (title === undefined || title.length === 0) {
        if (current === undefined) return
        titles.delete(sessionId)
        notify()
        return
      }
      if (current === title) return
      titles.set(sessionId, title)
      notify()
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
