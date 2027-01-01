/**
 * Fallback settings form for pages without the webUiSettings binder.
 * It binds by profile entry id, starts with the first candidate, and rebinds when the describe mirror names one of this package's rows.
 * An unanswered or refused mirror is not absence; an answered mirror with no candidate falls back to the namespace.
 * Mirror and bound-form subscriptions are released when the last listener unsubscribes and rebound on the next subscribe.
 */
import type { ConfigForm, ConfigFormSnapshot, ConfigForms } from '@deepseek-ai/dsh-client-ui-settings/client'

export interface ServedEntryFormOptions<_T> {
  forms: ConfigForms
  /** Candidate profile rows, most likely first; the last is the namespace fallback. */
  entryIds: readonly string[]
}

function pendingSnapshot<T>(): ConfigFormSnapshot<T> {
  return {
    status: 'loading',
    value: undefined,
    base: undefined,
    user: undefined,
    revision: undefined,
    writable: false,
  }
}

export function createServedEntryForm<T>(options: ServedEntryFormOptions<T>): ConfigForm<T> {
  const { forms, entryIds } = options
  const fallbackId = entryIds[0]
  const namespaceId = entryIds[entryIds.length - 1]
  const listeners = new Set<() => void>()
  let boundId: string | undefined
  let bound: ConfigForm<T> | undefined
  let offBound: (() => void) | undefined
  let offDescribe: (() => void) | undefined
  let started = false
  let snapshot: ConfigFormSnapshot<T> = pendingSnapshot<T>()

  const publish = (): void => {
    if (bound !== undefined) snapshot = bound.getSnapshot()
    for (const listener of [...listeners]) listener()
  }

  /**
   * Keeps the first candidate while the mirror is unanswered; falls back to the namespace only after an answered mirror omits every candidate.
   */
  const resolve = (): string => {
    let served: readonly string[] | undefined
    try {
      served = forms.describe().getSnapshot().view?.namespaces.map(row => row.ns)
    } catch {
      served = undefined
    }
    if (served === undefined || served.length === 0) return fallbackId
    return entryIds.find(id => served.includes(id)) ?? namespaceId
  }

  const bind = (): void => {
    const target = resolve()
    if (target === boundId && offBound !== undefined) return
    offBound?.()
    offBound = undefined
    let form: ConfigForm<T>
    try {
      form = forms.get<T>(target)
    } catch {
      // A refused entry stays unbound so the next mirror answer can retry.
      boundId = undefined
      return
    }
    boundId = target
    bound = form
    try {
      offBound = form.subscribe(() => { publish() })
    } catch {
      offBound = undefined
    }
    publish()
  }

  const start = (): void => {
    if (started) return
    started = true
    try {
      offDescribe = forms.describe().subscribe(() => { bind() })
    } catch {
      offDescribe = undefined
    }
    bind()
  }

  const stop = (): void => {
    if (!started) return
    started = false
    const offMirror = offDescribe
    const offForm = offBound
    offDescribe = undefined
    offBound = undefined
    boundId = undefined
    offForm?.()
    offMirror?.()
  }

  // ConfigForm has no disposer: keep non-subscribing callers working, and release upstream subscriptions once the last listener leaves.
  start()

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      start()
      return () => {
        if (!listeners.delete(listener)) return
        if (listeners.size === 0) stop()
      }
    },
    set: (field, value) => bound?.set(field, value) ?? Promise.resolve(false),
    unset: (field) => bound?.unset(field) ?? Promise.resolve(false),
    mutate: (ops, expectedRevision) => bound?.mutate(ops, expectedRevision) ?? Promise.resolve(false),
  }
}
