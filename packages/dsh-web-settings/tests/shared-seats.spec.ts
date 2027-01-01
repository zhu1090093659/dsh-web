import { afterEach, describe, expect, it } from 'vitest'
import { installPluginCard, type PluginCardContext, type PluginCardSeat } from '../../../shared/client/settings/plugin-card-seat.ts'
import { installWebExtensionPage, type WebExtensionPageContext, type WebExtensionPageService, type WebExtensionPageSeat } from '../../../shared/client/settings/web-extension-page.ts'

interface LiveInjection {
  key: string
  callback: () => () => void
  cleanup: (() => void) | undefined
  stopped: boolean
}

function createSlotWorld(initiallyDeclared: readonly string[] = [], failSeats: ReadonlySet<string> = new Set()) {
  const declared = new Set(initiallyDeclared)
  const injections = new Set<LiveInjection>()
  const entries: Array<{ options: Record<string, unknown>; component: unknown }> = []

  const startInjection = (record: LiveInjection): void => {
    if (record.stopped || record.cleanup !== undefined || !declared.has(record.key)) return
    record.cleanup = record.callback()
  }

  const stopInjection = (record: LiveInjection): void => {
    const cleanup = record.cleanup
    record.cleanup = undefined
    cleanup?.()
  }

  const slots = {
    inject: (key: string, callback: () => () => void) => {
      const record: LiveInjection = { key, callback, cleanup: undefined, stopped: false }
      injections.add(record)
      startInjection(record)
      return () => {
        if (record.stopped) return
        record.stopped = true
        stopInjection(record)
        injections.delete(record)
      }
    },
    register: (options: Record<string, unknown>, component: unknown) => {
      if (!declared.has(String(options.name))) throw new Error('slot is not declared: ' + String(options.name))
      if (failSeats.has(String(options.name))) throw new Error('registration refused for ' + String(options.name))
      const entry = { options, component }
      entries.push(entry)
      return () => {
        const index = entries.indexOf(entry)
        if (index >= 0) entries.splice(index, 1)
      }
    },
  }

  return {
    slots,
    entries,
    liveWatcherCount: () => injections.size,
    declare: (key: string) => {
      if (declared.has(key)) return
      declared.add(key)
      for (const record of [...injections]) if (record.key === key) startInjection(record)
    },
    collapse: (key: string) => {
      if (!declared.has(key)) return
      declared.delete(key)
      for (const record of [...injections]) if (record.key === key) stopInjection(record)
    },
  }
}

function createHarness(initiallyDeclared: readonly string[] = [], failSeats: ReadonlySet<string> = new Set()) {
  const world = createSlotWorld(initiallyDeclared, failSeats)
  const services: Record<string, unknown> = {}
  const effectDisposers: Array<() => void> = []
  const ctx = {
    slots: world.slots,
    get: (name: string) => services[name],
    effect: (factory: () => () => void) => {
      const dispose = factory()
      effectDisposers.push(dispose)
      return dispose
    },
  }
  return {
    world,
    services,
    ctx,
    disposeEffects: () => {
      for (const dispose of effectDisposers.splice(0)) dispose()
    },
  }
}

const cardSeat: PluginCardSeat = {
  bundle: '@linxin666/dsh-client-ui-example',
  id: 'example-card',
  order: 110,
  label: () => 'Example',
  locale: 'example',
  children: { 'example.child': { kind: 'list', scope: 'root' } },
  inject: () => ({ ready: true }),
  component: function ExampleCard() { return null },
}

const pageSeat: WebExtensionPageSeat = {
  key: 'example-page',
  order: 140,
  locale: 'example',
  label: () => 'Example Page',
  inject: () => ({ ready: true }),
  component: function ExamplePage() { return null },
}

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
})

describe('installPluginCard native slots.inject binding', () => {
  it('user group-absent card mounts once into official keyed seat even when family slot is declared first', () => {
    // Given both seats declared and no family group service loaded
    const h = createHarness(['web-ui.plugin.item', 'plugins.bundle.config'])
    cleanups.push(h.disposeEffects)
    // When the card is installed
    installPluginCard(h.ctx as PluginCardContext, cardSeat)
    // Then only the official keyed entry exists
    expect(h.world.entries).toHaveLength(1)
    expect(h.world.entries[0]?.options).toMatchObject({ name: 'plugins.bundle.config', key: cardSeat.bundle, locale: 'example' })
    expect(h.world.entries[0]?.options).not.toHaveProperty('id')
  })

  it('user group-loaded card mounts into family list seat instead of an already declared official seat', () => {
    // Given the official seat is declared before the card applies and the family group is live
    const h = createHarness(['web-ui.plugin.item', 'plugins.bundle.config'])
    h.services.webUiSettings = { bind: () => ({}) }
    cleanups.push(h.disposeEffects)
    // When the card is installed
    installPluginCard(h.ctx as PluginCardContext, cardSeat)
    // Then it registers once in the family list seat
    expect(h.world.entries).toHaveLength(1)
    expect(h.world.entries[0]?.options).toMatchObject({ name: 'web-ui.plugin.item', id: 'example-card', order: 110 })
    expect(h.world.entries[0]?.options).not.toHaveProperty('key')
  })

  it('user card follows family declaration lifetime across late arrival, collapse and re-declaration', () => {
    // Given an official seat live and the group family slot not yet declared
    const h = createHarness(['plugins.bundle.config'])
    cleanups.push(h.disposeEffects)
    installPluginCard(h.ctx as PluginCardContext, cardSeat)
    expect(h.world.entries.map(entry => entry.options.name)).toEqual(['plugins.bundle.config'])
    // When the group service and family slot arrive
    h.services.webUiSettings = { bind: () => ({}) }
    h.world.declare('web-ui.plugin.item')
    // Then the card moves to family without duplicating
    expect(h.world.entries.map(entry => entry.options.name)).toEqual(['web-ui.plugin.item'])
    // When the family slot collapses before the service record disappears
    h.world.collapse('web-ui.plugin.item')
    // Then the card immediately returns to the live official seat
    expect(h.world.entries.map(entry => entry.options.name)).toEqual(['plugins.bundle.config'])
    // When the family slot is declared again
    h.world.declare('web-ui.plugin.item')
    // Then it moves back into family exactly once
    expect(h.world.entries.map(entry => entry.options.name)).toEqual(['web-ui.plugin.item'])
  })

  it('user card waits for native slot declaration via slots.inject and releases all watchers on dispose', () => {
    // Given no candidate slot declared at install time
    const h = createHarness()
    cleanups.push(h.disposeEffects)
    installPluginCard(h.ctx as PluginCardContext, cardSeat)
    expect(h.world.entries).toEqual([])
    // When the official declaration forms
    h.world.declare('plugins.bundle.config')
    // Then the card mounts once
    expect(h.world.entries).toHaveLength(1)
    // When the declaration collapses and forms again
    h.world.collapse('plugins.bundle.config')
    expect(h.world.entries).toEqual([])
    h.world.declare('plugins.bundle.config')
    // Then the card re-registers once, and disposing the caller effect releases both watchers and the entry
    expect(h.world.entries).toHaveLength(1)
    expect(h.world.liveWatcherCount()).toBe(2)
    h.disposeEffects()
    expect(h.world.entries).toEqual([])
    expect(h.world.liveWatcherCount()).toBe(0)
  })

  it('operator refused card registration is contained without throwing into plugin apply', () => {
    // Given an official seat that refuses registration and a quiet console
    const h = createHarness(['plugins.bundle.config'], new Set(['plugins.bundle.config']))
    cleanups.push(h.disposeEffects)
    const previousWarn = console.warn
    console.warn = () => {}
    try {
      // When the card is installed
      installPluginCard(h.ctx as PluginCardContext, cardSeat)
      // Then activation survives and no half-registered entry is tracked
      expect(h.world.entries).toEqual([])
      h.disposeEffects()
      expect(h.world.liveWatcherCount()).toBe(0)
    } finally {
      console.warn = previousWarn
    }
  })
})

describe('installWebExtensionPage native slots.inject binding', () => {
  it('user page moves between standalone section and integrated parent and disposes cleanly', () => {
    // Given a standalone settings.section and no webUiExtensions service
    const h = createHarness(['settings.section'])
    const integratedPages: WebExtensionPageSeat[] = []
    const service: WebExtensionPageService = {
      sectionId: 'web-ui-plugins',
      registerPage: (page) => {
        integratedPages.push(page)
        return () => {
          const index = integratedPages.indexOf(page)
          if (index >= 0) integratedPages.splice(index, 1)
        }
      },
    }
    const dispose = installWebExtensionPage(h.ctx as WebExtensionPageContext, pageSeat)
    cleanups.push(dispose)
    expect(h.world.entries.map(entry => entry.options.name)).toEqual(['settings.section'])
    expect(h.world.entries[0]?.options.id).toBe('example-page')
    // When the group arrives and declares web-ui.extension
    h.services.webUiExtensions = service
    h.world.declare('web-ui.extension')
    // Then the standalone entry is replaced by one integrated page
    expect(h.world.entries).toEqual([])
    expect(integratedPages).toEqual([pageSeat])
    // When the integrated slot collapses and the service leaves
    h.world.collapse('web-ui.extension')
    h.services.webUiExtensions = undefined
    // Then the standalone section returns without duplication
    expect(h.world.entries).toHaveLength(1)
    expect(h.world.entries[0]?.options.name).toBe('settings.section')
    expect(integratedPages).toEqual([])
    // When the returned disposer is called twice
    dispose()
    dispose()
    h.disposeEffects()
    expect(h.world.entries).toEqual([])
    expect(h.world.liveWatcherCount()).toBe(0)
  })

  it('user page with live parent waits for web-ui.extension declaration before registering integrated', () => {
    // Given webUiExtensions already present but neither target slot declared
    const h = createHarness()
    const integratedPages: WebExtensionPageSeat[] = []
    h.services.webUiExtensions = {
      sectionId: 'web-ui-plugins',
      registerPage: (page: WebExtensionPageSeat) => {
        integratedPages.push(page)
        return () => { integratedPages.splice(integratedPages.indexOf(page), 1) }
      },
    }
    const dispose = installWebExtensionPage(h.ctx as WebExtensionPageContext, pageSeat)
    cleanups.push(dispose)
    expect(integratedPages).toEqual([])
    // When web-ui.extension is declared
    h.world.declare('web-ui.extension')
    // Then the integrated page registers once
    expect(integratedPages).toEqual([pageSeat])
    // When the integrated declaration collapses while legacy settings.section is live
    h.world.declare('settings.section')
    h.world.collapse('web-ui.extension')
    // Then the page falls back to the legacy section without a leftover integrated entry
    expect(integratedPages).toEqual([])
    expect(h.world.entries.map(entry => entry.options.name)).toEqual(['settings.section'])
  })
})
