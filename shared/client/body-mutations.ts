/**
 * Shares one body observer across separately bundled family plugins.
 * The Symbol.for registry lets generated module copies reach the same hub.
 * Subscribers run at most once per frame; invalidation-only subscribers retain no records.
 * The last disposer releases the observer and pending records.
 * Without requestAnimationFrame the hub flushes synchronously.
 */

interface BodyMutationHub {
  observer: MutationObserver
  subscribers: Set<(records: MutationRecord[]) => void>
  pending: MutationRecord[]
  scheduled: boolean
  frame?: number
}

const HUB_KEY = Symbol.for('dsh-web.body-mutation-hub')
const INVALIDATION_ONLY = Symbol.for('dsh-web.body-mutation-invalidation')
type Subscriber = ((records: MutationRecord[]) => void) & { [INVALIDATION_ONLY]?: true }

function needsRecords(subscribers: Set<(records: MutationRecord[]) => void>): boolean {
  for (const listener of subscribers) {
    if (!(listener as Subscriber)[INVALIDATION_ONLY]) return true
  }
  return false
}

/** Subscribes without retaining records; older hubs ignore the marker until reload. */
export function subscribeBodyInvalidations(subscriber: () => void): () => void {
  const listener: Subscriber = () => { subscriber() }
  listener[INVALIDATION_ONLY] = true
  return subscribeBodyMutations(listener)
}

export function subscribeBodyMutations(subscriber: (records: MutationRecord[]) => void): () => void {
  if (typeof globalThis === 'undefined' || typeof document === 'undefined') return () => {}
  if (typeof MutationObserver !== 'function') return () => {}
  const registry = globalThis as unknown as Record<symbol, unknown>
  let hub = registry[HUB_KEY] as BodyMutationHub | undefined
  if (hub === undefined) {
    const subscribers = new Set<(records: MutationRecord[]) => void>()
    const created: BodyMutationHub = {
      observer: undefined as unknown as MutationObserver,
      subscribers,
      pending: [],
      scheduled: false,
    }
    const flush = (): void => {
      created.frame = undefined
      created.scheduled = false
      const batch = created.pending
      created.pending = []
      for (const listener of [...subscribers]) {
        if (!subscribers.has(listener)) continue
        try {
          listener(batch)
        } catch {
          // Isolate subscriber failures so one consumer cannot stop the shared flush.
        }
      }
    }
    const schedule = (): void => {
      if (created.scheduled) return
      created.scheduled = true
      if (typeof requestAnimationFrame === 'function') created.frame = requestAnimationFrame(flush)
      else flush()
    }
    created.observer = new MutationObserver((records) => {
      if (needsRecords(subscribers)) {
        for (const record of records) created.pending.push(record)
      }
      schedule()
    })
    created.observer.observe(document.body ?? document.documentElement, { childList: true, subtree: true })
    registry[HUB_KEY] = created
    hub = created
  }
  const active = hub
  active.subscribers.add(subscriber)
  let subscribed = true
  return () => {
    if (!subscribed) return
    subscribed = false
    active.subscribers.delete(subscriber)
    if (!needsRecords(active.subscribers)) active.pending = []
    if (active.subscribers.size === 0 && registry[HUB_KEY] === active) {
      active.observer.disconnect()
      if (active.frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(active.frame)
      active.frame = undefined
      active.pending = []
      active.scheduled = false
      delete registry[HUB_KEY]
    }
  }
}