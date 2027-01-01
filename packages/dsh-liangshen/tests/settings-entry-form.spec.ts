/** @vitest-environment jsdom */

import { describe, expect, it, vi } from 'vitest'
import { createServedEntryForm } from '../src/client/settings-entry-form.ts'

const ENTRY_IDS = ['web-ui-example', 'ui-example', 'example'] as const

function fakeForm(entryId: string) {
  const listeners = new Set<() => void>()
  let snapshot = {
    status: 'ready' as const,
    value: { enabled: true },
    base: undefined,
    user: undefined,
    revision: 1,
    writable: true,
  }
  return {
    entryId,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: async () => true,
    unset: async () => true,
    mutate: async () => true,
    activeListeners: () => listeners.size,
    publishEnabled: (enabled: boolean, revision: number) => {
      snapshot = { ...snapshot, value: { enabled }, revision }
      for (const listener of [...listeners]) listener()
    },
  }
}

function service(rows?: string[]) {
  const requests: string[] = []
  const created: Array<ReturnType<typeof fakeForm>> = []
  const mirrorListeners = new Set<() => void>()
  const state = { rows }
  const forms = {
    get: vi.fn((entryId: string) => {
      requests.push(entryId)
      const form = fakeForm(entryId)
      created.push(form)
      return form
    }),
    describe: () => ({
      getSnapshot: () => (state.rows === undefined
        ? { status: 'idle' as const, view: undefined, error: null }
        : {
            status: 'ready' as const,
            view: { namespaces: state.rows.map(ns => ({ ns })), writable: true, hasDocument: true },
            error: null,
          }),
      subscribe: (listener: () => void) => {
        mirrorListeners.add(listener)
        return () => { mirrorListeners.delete(listener) }
      },
    }),
  }
  return {
    forms,
    requests,
    mirrorListenerCount: () => mirrorListeners.size,
    activeBoundListeners: (entryId?: string) =>
      created
        .filter(form => entryId === undefined || form.entryId === entryId)
        .reduce((sum, form) => sum + form.activeListeners(), 0),
    publishBound: (entryId: string, enabled: boolean, revision: number) => {
      for (const form of created.filter(item => item.entryId === entryId)) form.publishEnabled(enabled, revision)
    },
    answer: (next: string[]) => {
      state.rows = next
      for (const listener of [...mirrorListeners]) listener()
    },
  }
}

describe('createServedEntryForm', () => {
  it('user whose mirror has not answered yet gets the first candidate row bound', () => {
    // Given a cold start where the describe mirror holds no answer
    const { forms, requests } = service()
    // When the fallback form is created
    createServedEntryForm({ forms, entryIds: ENTRY_IDS })
    // Then it binds the most likely row rather than the bare namespace
    expect(requests).toEqual(['web-ui-example'])
  })

  it('user whose mirror answers the aggregate row keeps one binding', () => {
    // Given a mirror that already names the aggregate row
    const { forms, requests, answer } = service(['web-ui-example'])
    createServedEntryForm({ forms, entryIds: ENTRY_IDS })
    // When the mirror republishes the same answer
    answer(['web-ui-example'])
    // Then no second form is requested, because the id did not move
    expect(requests).toEqual(['web-ui-example'])
  })

  it('user on a standalone install is rebound to the standalone row once the mirror answers', () => {
    // Given a cold start, where the first binding is the aggregate row by default
    const { forms, requests, answer } = service()
    createServedEntryForm({ forms, entryIds: ENTRY_IDS })
    expect(requests).toEqual(['web-ui-example'])
    // When the mirror answers with this profile's own standalone row
    answer(['ui-example'])
    // Then the form is rebound onto that row instead of keeping a dead entry id
    expect(requests).toEqual(['web-ui-example', 'ui-example'])
  })

  it('user of a profile serving none of this package rows gets the bare namespace bound', () => {
    // Given a mirror that explicitly answers with other packages' rows
    const { forms, requests } = service(['web-ui-other', 'web-ui-someone-else'])
    // When the fallback form is created
    createServedEntryForm({ forms, entryIds: ENTRY_IDS })
    // Then the namespace itself is addressed, the pre-0.1.7 keying shape
    expect(requests).toEqual(['example'])
  })

  it('user whose mirror read is refused keeps the first candidate row', () => {
    // Given a mirror that throws instead of answering
    const { forms } = service()
    forms.describe = () => ({
      getSnapshot: () => { throw new Error('mirror unavailable') },
      subscribe: () => () => {},
    })
    const requests: string[] = []
    const refusing = {
      get: (entryId: string) => { requests.push(entryId); return fakeForm(entryId) },
      describe: forms.describe,
    }
    // When the fallback form is created
    const form = createServedEntryForm({ forms: refusing as never, entryIds: ENTRY_IDS })
    // Then the refusal is treated as unanswered, not as absence
    expect(requests).toEqual(['web-ui-example'])
    expect(form.getSnapshot().status).toBe('ready')
  })

  it('user whose mirror answers an empty document keeps the first candidate row', () => {
    // Given a mirror that answered with no namespace at all
    const { forms, requests } = service([])
    // When the fallback form is created
    createServedEntryForm({ forms, entryIds: ENTRY_IDS })
    // Then the empty answer is not read as "this package serves nothing"
    expect(requests).toEqual(['web-ui-example'])
  })

  it('user gets the bound form snapshot forwarded through the wrapper', () => {
    // Given a bound fallback form
    const { forms } = service(['web-ui-example'])
    const form = createServedEntryForm<{ enabled: boolean }>({ forms, entryIds: ENTRY_IDS })
    // When the card reads the wrapper
    // Then it sees the delegated entry's own snapshot
    expect(form.getSnapshot().value).toEqual({ enabled: true })
    expect(form.getSnapshot().status).toBe('ready')
  })

  it('user whose write reaches the wrapper lands on the bound entry form', async () => {
    // Given a bound fallback form over the aggregate row
    const { forms } = service(['web-ui-example'])
    const form = createServedEntryForm<{ enabled: boolean }>({ forms, entryIds: ENTRY_IDS })
    // When the card writes through the wrapper
    // Then the write is delegated to that entry's form
    await expect(form.set('enabled', false)).resolves.toBe(true)
    await expect(form.unset('enabled')).resolves.toBe(true)
    await expect(form.mutate([])).resolves.toBe(true)
  })
})

describe('createServedEntryForm subscription lifecycle', () => {
  it('user last unsubscribe releases both the describe subscription and the bound form subscription', () => {
    // Given a subscribed fallback form bound to the aggregate row
    const h = service(['web-ui-example'])
    const form = createServedEntryForm<{ enabled: boolean }>({ forms: h.forms, entryIds: ENTRY_IDS })
    const unsubscribe = form.subscribe(() => {})
    expect(h.mirrorListenerCount()).toBe(1)
    expect(h.activeBoundListeners('web-ui-example')).toBe(1)
    // When the last listener unsubscribes
    unsubscribe()
    // Then both upstream subscriptions are released
    expect(h.mirrorListenerCount()).toBe(0)
    expect(h.activeBoundListeners()).toBe(0)
  })

  it('user unsubscribe of one of two listeners keeps the shared subscriptions alive until the last one leaves', () => {
    // Given two listeners attached to the same fallback form
    const h = service(['web-ui-example'])
    const form = createServedEntryForm<{ enabled: boolean }>({ forms: h.forms, entryIds: ENTRY_IDS })
    const firstSeen: boolean[] = []
    const secondSeen: boolean[] = []
    const offFirst = form.subscribe(() => { firstSeen.push(form.getSnapshot().value.enabled) })
    const offSecond = form.subscribe(() => { secondSeen.push(form.getSnapshot().value.enabled) })
    // When only the first listener unsubscribes and the bound form later publishes
    offFirst()
    h.publishBound('web-ui-example', false, 2)
    // Then upstream stays subscribed, only the second listener is notified, and the final leave releases both
    expect(h.mirrorListenerCount()).toBe(1)
    expect(h.activeBoundListeners()).toBe(1)
    expect(firstSeen).toEqual([])
    expect(secondSeen).toEqual([false])
    offSecond()
    expect(h.mirrorListenerCount()).toBe(0)
    expect(h.activeBoundListeners()).toBe(0)
  })

  it('user next subscribe after release rebinds to the current mirror answer and resumes updates', () => {
    // Given a form that subscribed, unsubscribed its last listener, and missed a mirror row move while idle
    const h = service(['web-ui-example'])
    const form = createServedEntryForm<{ enabled: boolean }>({ forms: h.forms, entryIds: ENTRY_IDS })
    const firstUnsubscribe = form.subscribe(() => {})
    firstUnsubscribe()
    h.answer(['ui-example'])
    expect(h.requests).toEqual(['web-ui-example'])
    const seen: boolean[] = []
    // When a new listener subscribes and the rebound native form publishes
    const secondUnsubscribe = form.subscribe(() => { seen.push(form.getSnapshot().value.enabled) })
    h.publishBound('ui-example', false, 7)
    // Then it binds the mirror's current row, delegates snapshot reads and forwards fresh events
    expect(h.requests).toEqual(['web-ui-example', 'ui-example'])
    expect(h.mirrorListenerCount()).toBe(1)
    expect(h.activeBoundListeners('web-ui-example')).toBe(0)
    expect(h.activeBoundListeners('ui-example')).toBe(1)
    expect(form.getSnapshot().value).toEqual({ enabled: false })
    expect(form.getSnapshot().revision).toBe(7)
    expect(seen).toEqual([true, false])
    secondUnsubscribe()
    expect(h.mirrorListenerCount()).toBe(0)
    expect(h.activeBoundListeners('ui-example')).toBe(0)
  })

  it('user unmount cleanup stops forwarding native form updates after last unsubscribe', () => {
    // Given a listener that already received one live update before unmount
    const h = service(['web-ui-example'])
    const form = createServedEntryForm<{ enabled: boolean }>({ forms: h.forms, entryIds: ENTRY_IDS })
    const seen: Array<{ enabled: boolean; revision: number }> = []
    const unsubscribe = form.subscribe(() => {
      const snap = form.getSnapshot()
      seen.push({ enabled: snap.value.enabled, revision: snap.revision ?? 0 })
    })
    h.publishBound('web-ui-example', false, 2)
    // When the listener unmounts and the native form keeps changing
    unsubscribe()
    h.publishBound('web-ui-example', true, 3)
    // Then no post-unmount notification reaches the unmounted consumer
    expect(seen).toEqual([{ enabled: false, revision: 2 }])
    expect(h.activeBoundListeners()).toBe(0)
    expect(h.mirrorListenerCount()).toBe(0)
  })
})
