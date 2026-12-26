// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/client/index.ts'

const PANEL_SEATS = new Set(['main', 'sidebar.panellist'])

function unavailableSettingsForm() {
  return {
    getSnapshot: () => ({
      status: 'unavailable',
      value: undefined,
      base: undefined,
      user: undefined,
      revision: undefined,
      writable: false,
    }),
    subscribe: () => () => {},
    mutate: async () => false,
    set: async () => false,
    unset: async () => false,
  }
}

interface Registration {
  name: string
  options: Record<string, unknown>
  live: boolean
}

// The fake registry must bind registrations to the caller fiber, matching the real slot lifecycle.
function applyContext() {
  const disposers: Array<() => void> = []
  const registrations: Registration[] = []
  const selectPanelCalls: Array<string | null> = []
  const listenerCounts = { sessions: 0, workspaces: 0 }
  const services: Record<string, unknown> = {
    sessions: {
      list: {
        getSnapshot: () => ({ byId: {} }),
        subscribe: () => {
          listenerCounts.sessions += 1
          return () => { listenerCounts.sessions -= 1 }
        },
      },
    },
    workspaces: {
      list: {
        getSnapshot: () => ({ items: [] }),
        subscribe: () => {
          listenerCounts.workspaces += 1
          return () => { listenerCounts.workspaces -= 1 }
        },
      },
      create: async () => ({ workspaceId: 'w1' }),
    },
    remote: {},
    connection: { api: {} },
    layout: {
      selectPanel: (id: string | null) => { selectPanelCalls.push(id) },
      panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} },
    },
  }
  const slots = {
    register: (options: Record<string, unknown>) => {
      const record: Registration = { name: String(options.name), options, live: true }
      registrations.push(record)
      const release = (): void => { record.live = false }
      disposers.push(release)
      return release
    },
    inject: (_key: string, callback: () => () => void) => {
      const release = callback()
      disposers.push(release)
      return release
    },
  }
  const ctx = {
    effect(callback: () => void | (() => void)) {
      const disposer = callback()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    get: (name: string) => services[name],
    on: () => () => {},
    inject: (_names: readonly string[], _callback: unknown) => ({ dispose: async () => {} }),
    locale: {
      register: () => () => {},
      bind: () => (key: string) => key,
      subscribe: () => () => {},
    },
    configForms: {
      get: () => unavailableSettingsForm(),
      describe: () => { throw new Error('no describe mirror') },
    },
    slots,
  }
  return { ctx: ctx as never, disposers, registrations, selectPanelCalls, listenerCounts }
}

describe('task-board client apply fiber ownership', () => {
  beforeEach(() => {
    delete (globalThis as { __dshTaskboardApplied?: boolean }).__dshTaskboardApplied
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('operator sees both panel seats registered while the fiber lives, and released when it disposes', () => {
    // Given a client context whose fiber the loader can dispose
    const { ctx, disposers, registrations } = applyContext()

    // When the plugin applies
    apply(ctx)

    // Then the sidebar row and the center-column page are both contributed into
    const panelSeats = registrations.filter(entry => PANEL_SEATS.has(entry.name))
    expect(panelSeats.map(entry => entry.name).sort()).toEqual(['main', 'sidebar.panellist'])
    expect(registrations.every(entry => entry.live)).toBe(true)

    for (const dispose of disposers.splice(0).reverse()) dispose()

    expect(registrations.some(entry => entry.live)).toBe(false)
    expect(disposers).toHaveLength(0)
  })

  it('operator sees the seats return when the task board applies again after a fiber teardown', () => {
    // Given a mounted board whose fiber the loader unloaded
    const first = applyContext()
    apply(first.ctx)
    for (const dispose of first.disposers.splice(0).reverse()) dispose()
    expect(first.registrations.some(entry => entry.live)).toBe(false)

    // When the rebuilt bundle applies into the same document
    const second = applyContext()
    apply(second.ctx)

    // Then exactly one live row/page pair is registered again, not a stale one
    const live = second.registrations.filter(entry => PANEL_SEATS.has(entry.name))
    expect(live.map(entry => entry.name).sort()).toEqual(['main', 'sidebar.panellist'])
    expect(second.registrations.filter(entry => entry.name === 'sidebar.panellist')).toHaveLength(1)
  })

  it('operator switching language sees the sidebar row label follow', () => {
    // Given a live registration
    const { ctx, registrations } = applyContext()
    apply(ctx)

    // When the shell reads the row label (resolveSlotLabel calls a function label)
    const row = registrations.find(entry => entry.name === 'sidebar.panellist')
    const label = row?.options.label

    // Then it is a function, so the shell re-resolves it on every locale change
    expect(typeof label).toBe('function')
    expect((label as () => string)()).toBe('entry.label')
  })

  it('operator on the home page gets the hero summary seat registered and released with its listeners on teardown', () => {
    // Given a client context with observable panel selection and list subscriptions
    const { ctx, disposers, registrations, selectPanelCalls, listenerCounts } = applyContext()

    // When the plugin applies and the injected hero actions run
    apply(ctx)
    const hero = registrations.filter(entry => entry.name === 'conversation.hero.frame')
    const face = (hero[0]?.options.inject as (() => {
      onOpenBoard: () => void
      onNewTask: (workspaceId?: string) => void
      controller: { getSnapshot: () => { boardOpen: boolean }; consumeComposeDraft: () => unknown }
      currentWorkspace: { getSnapshot: () => string | undefined }
    }) | undefined)?.()
    face?.onOpenBoard()
    face?.onNewTask('w1')

    // Then the hero seat is live, selects the board panel, and every list listener is released on teardown
    expect(hero).toHaveLength(1)
    expect(hero[0]!.options.id).toBe('task-board-home')
    expect(hero[0]!.options.order).toBe(50)
    expect(selectPanelCalls).toContain('task-board')
    expect(face?.controller.getSnapshot().boardOpen).toBe(true)
    expect(face?.controller.consumeComposeDraft()).toEqual({ workspaceId: 'w1' })
    expect(face?.currentWorkspace.getSnapshot()).toBeUndefined()
    expect(listenerCounts.sessions).toBeGreaterThan(0)
    expect(listenerCounts.workspaces).toBeGreaterThan(0)

    for (const dispose of disposers.splice(0).reverse()) dispose()
    expect(registrations.every(entry => !entry.live)).toBe(true)
    expect(listenerCounts.sessions).toBe(0)
    expect(listenerCounts.workspaces).toBe(0)
  })
})
