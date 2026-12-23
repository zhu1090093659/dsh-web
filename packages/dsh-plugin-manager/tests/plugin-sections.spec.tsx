// @vitest-environment jsdom
import { createElement, act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { apply } from '../src/client/index.ts'
import { en, zh } from '../src/client/locales.ts'
import {
  BUILTIN_GROUP_ENTRY_ID,
  createPluginSectionSource,
  openPluginSection,
  PluginManagerSectionDetail,
  PLUGIN_SECTION_ID,
  PRESETS_GROUP_ENTRY_ID,
} from '../src/client/sections.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { fn() } catch { /* idempotent teardown */ }
  }
  document.body.replaceChildren()
})

interface ApplyBenchOptions {
  hasPluginSections?: boolean
  hasOpenSection?: boolean
  declareSectionSlot?: boolean
}

function makeApplyBench(options: ApplyBenchOptions = {}) {
  const services = new Map<string, unknown>()
  const effectDisposers: Array<() => void> = []
  const sectionRegistrations: Array<{ id: string; source: { getSnapshot(): unknown } }> = []
  const openSectionCalls: Array<{ sectionId: string; entryId: string }> = []
  const slotEntries: Array<{ options: Record<string, unknown>; component: unknown; disposed: boolean }> = []
  const slotInjects: Array<{ name: string; cb: () => unknown; active: boolean; stopped: boolean; cleanup?: (() => void) | undefined }> = []
  const ctxInjects: Array<{ deps: string[]; cb: (scope: unknown) => void; active: boolean; cleanup: Array<() => void> }> = []
  const declared = new Set<string>(['plugins.tab', 'plugins.detail.section'])
  if (options.declareSectionSlot === true) declared.add('plugins.section.detail')
  let lang: 'zh' | 'en' = 'zh'
  const localeListeners = new Set<() => void>()

  services.set('connection', { isLoopback: true, rpc: { call: async () => ({ ok: true, value: {} }) } })

  if (options.hasPluginSections !== false) {
    services.set('pluginSections', {
      register: (registration: { id: string; source: { getSnapshot(): unknown } }) => {
        const record = { id: registration.id, source: registration.source }
        sectionRegistrations.push(record)
        return () => {
          const index = sectionRegistrations.indexOf(record)
          if (index >= 0) sectionRegistrations.splice(index, 1)
        }
      },
    })
  }
  if (options.hasOpenSection !== false) {
    services.set('pluginNavigation', {
      openSection: (sectionId: string, entryId: string) => { openSectionCalls.push({ sectionId, entryId }) },
    })
  }

  const reconcileSlots = (): void => {
    for (const entry of slotInjects) {
      if (entry.stopped) continue
      const should = declared.has(entry.name)
      if (should && !entry.active) {
        const result = entry.cb()
        entry.cleanup = typeof result === 'function' ? result as () => void : () => {}
        entry.active = true
      } else if (!should && entry.active) {
        entry.cleanup?.()
        entry.cleanup = undefined
        entry.active = false
      }
    }
  }

  const reconcileInject = (): void => {
    for (const entry of ctxInjects) {
      const ready = entry.deps.every(dep => services.has(dep))
      if (ready && !entry.active) {
        const disposers: Array<() => void> = []
        entry.cleanup = disposers
        const scope = {
          get: (name: string) => services.get(name),
          effect: (fn: () => unknown) => {
            const value = fn()
            if (typeof value === 'function') disposers.push(value as () => void)
          },
        }
        entry.cb(scope)
        entry.active = true
      } else if (!ready && entry.active) {
        for (const dispose of entry.cleanup.splice(0).reverse()) dispose()
        entry.active = false
      }
    }
  }

  const ctx = {
    get: (name: string) => services.get(name),
    provide: (name: string, value: unknown) => {
      services.set(name, value)
      reconcileInject()
      return () => {
        services.delete(name)
        reconcileInject()
      }
    },
    effect: (fn: () => unknown) => {
      const value = fn()
      if (typeof value === 'function') effectDisposers.push(value as () => void)
      return () => {}
    },
    inject: (deps: string[], cb: (scope: unknown) => void) => {
      ctxInjects.push({ deps, cb, active: false, cleanup: [] })
      reconcileInject()
    },
    locale: {
      register: () => () => {},
      bind: () => (key: string) => (lang === 'zh' ? zh : en)[key as keyof typeof zh] ?? key,
      resolveText: (text: unknown) => typeof text === 'string' ? text : String(text),
      subscribe: (listener: () => void) => {
        localeListeners.add(listener)
        return () => { localeListeners.delete(listener) }
      },
    },
    slots: {
      inject: (name: string, cb: () => unknown) => {
        const entry: { name: string; cb: () => unknown; active: boolean; stopped: boolean; cleanup?: () => void } = { name, cb, active: false, stopped: false }
        slotInjects.push(entry)
        reconcileSlots()
        return () => {
          entry.stopped = true
          entry.cleanup?.()
          entry.active = false
        }
      },
      register: (slotOptions: Record<string, unknown>, component: unknown) => {
        const record = { options: slotOptions, component, disposed: false }
        slotEntries.push(record)
        return () => { record.disposed = true }
      },
    },
  }

  act(() => { apply(ctx as unknown as ClientContext) })

  return {
    openSectionCalls,
    sectionRegistrations,
    activeSlots: (name: string) => slotEntries.filter(entry => !entry.disposed && entry.options.name === name),
    declareSlot: (name: string) => { declared.add(name); reconcileSlots() },
    withdrawSlot: (name: string) => { declared.delete(name); reconcileSlots() },
    provideService: (name: string, value: unknown) => { services.set(name, value); reconcileInject() },
    withdrawService: (name: string) => { services.delete(name); reconcileInject() },
    setLanguage: (next: 'zh' | 'en') => { lang = next; for (const fn of [...localeListeners]) fn() },
    disposeAll: () => {
      act(() => {
        for (const entry of slotInjects) {
          entry.cleanup?.()
          entry.active = false
        }
        for (const entry of ctxInjects) for (const dispose of entry.cleanup.splice(0).reverse()) dispose()
        for (const dispose of effectDisposers.splice(0).reverse()) dispose()
      })
    },
  }
}

describe('dsh-plugin-manager section slots and openSection navigation', () => {
  it('user section source exposes localized group labels without packageName so sidebar search routes to section detail', () => {
    // Given a section source built over the zh dictionary
    const dict = zh as Record<string, string>
    const source = createPluginSectionSource(key => dict[key] ?? key)
    cleanups.push(() => { source.dispose() })

    // When snapshot and entry shape are read
    const snap = source.getSnapshot()

    // Then two group entries carry localized labels and omit packageName (keeps custom detail slot routing)
    expect(snap.label).toBe('插件管理分组')
    expect(snap.entries).toEqual([
      { id: 'builtin-plugins', label: '内置插件', enabled: true },
      { id: 'agent-presets', label: 'Agent 预设', enabled: true },
    ])
    expect(snap.entries.some(entry => 'packageName' in entry)).toBe(false)
  })

  it('user switching locale refreshes section labels and notifies section subscribers', () => {
    // Given a locale store with zh active and a source subscribed to its changes
    let currentLang: 'zh' | 'en' = 'zh'
    const listeners = new Set<() => void>()
    const locale = { subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } } }
    const source = createPluginSectionSource(
      key => (currentLang === 'zh' ? zh : en)[key as keyof typeof zh] as string,
      locale,
    )
    cleanups.push(() => { source.dispose() })
    let notified = 0
    const unsubscribe = source.subscribe(() => { notified += 1 })

    // When language flips to en and locale listeners run
    currentLang = 'en'
    for (const listener of [...listeners]) listener()
    unsubscribe()

    // Then subscribers were notified once and labels read the en dictionary
    expect(notified).toBe(1)
    expect(source.getSnapshot().entries.map(entry => entry.label)).toEqual(['Built-in plugins', 'Agent presets'])
    expect(source.getSnapshot().label).toBe('Plugin manager groups')
  })

  it('operator openPluginSection prefers pluginNavigation.openSection and returns false when absent or unknown', () => {
    // Given a ctx with pluginNavigation.openSection and a ctx without it
    const calls: Array<{ sectionId: string; entryId: string }> = []
    const withNav = { get: (name: string) => name === 'pluginNavigation' ? { openSection: (s: string, e: string) => calls.push({ sectionId: s, entryId: e }) } : undefined }
    const withoutNav = { get: () => undefined }

    // When opening a known group and an unknown entry id
    const opened = openPluginSection(withNav, PRESETS_GROUP_ENTRY_ID)
    const unknown = openPluginSection(withNav, 'not-a-group')
    const fallback = openPluginSection(withoutNav, PRESETS_GROUP_ENTRY_ID)

    // Then only the known entry with service present invoked openSection(PLUGIN_SECTION_ID, entryId)
    expect(opened).toBe(true)
    expect(unknown).toBe(false)
    expect(fallback).toBe(false)
    expect(calls).toEqual([{ sectionId: PLUGIN_SECTION_ID, entryId: PRESETS_GROUP_ENTRY_ID }])
  })

  it('user on an Alpha host with pluginSections, plugins.section.detail, and openSection gets sidebar groups and openSection links', () => {
    // Given a client context simulating Alpha ui-plugin-manager services and slots
    const bench = makeApplyBench({ hasPluginSections: true, hasOpenSection: true, declareSectionSlot: true })
    cleanups.push(bench.disposeAll)

    // When registration settles
    const sectionSlots = bench.activeSlots('plugins.section.detail')
    const detailSlots = bench.activeSlots('plugins.detail.section')

    // Then pluginSections section and its keyed detail slot are registered once, while plugins.tab and plugins.detail.section remain
    expect(bench.sectionRegistrations.map(entry => entry.id)).toEqual([PLUGIN_SECTION_ID])
    expect(sectionSlots).toHaveLength(1)
    expect(sectionSlots[0]?.options.key).toBe(PLUGIN_SECTION_ID)
    expect(detailSlots.map(entry => entry.options.id)).toEqual(['family-update-check'])
    expect(bench.activeSlots('plugins.tab').map(entry => entry.options.id)).toEqual(['builtin-plugins', 'agent-presets'])

    // And injected openGroup uses pluginNavigation.openSection directly
    const injected = (sectionSlots[0]?.options.inject as (() => Record<string, unknown>) | undefined)?.() as { openGroup?: (id: string) => boolean } | undefined
    const result = injected?.openGroup?.(BUILTIN_GROUP_ENTRY_ID)
    expect(result).toBe(true)
    expect(bench.openSectionCalls).toEqual([{ sectionId: PLUGIN_SECTION_ID, entryId: BUILTIN_GROUP_ENTRY_ID }])

    // And changing UI language updates the section snapshot labels used by sidebar search
    act(() => { bench.setLanguage('en') })
    const englishSnapshot = bench.sectionRegistrations[0]?.source.getSnapshot() as { entries: Array<{ label: string }> } | undefined
    expect(englishSnapshot?.entries.map(entry => entry.label)).toEqual(['Built-in plugins', 'Agent presets'])
  })

  it('user on a legacy host without pluginSections and plugins.section.detail keeps plugins.tab and plugins.detail.section only', async () => {
    // Given legacy services (no pluginSections, no pluginNavigation) and undeclared plugins.section.detail
    const bench = makeApplyBench({ hasPluginSections: false, hasOpenSection: false, declareSectionSlot: false })

    // When registration runs on legacy services
    // Then neither pluginSections nor plugins.section.detail registers, legacy tabs and detail block stay
    expect(bench.sectionRegistrations).toEqual([])
    expect(bench.activeSlots('plugins.section.detail')).toEqual([])
    expect(bench.activeSlots('plugins.tab').map(entry => entry.options.id)).toEqual(['builtin-plugins', 'agent-presets'])
    expect(bench.activeSlots('plugins.detail.section').map(entry => entry.options.id)).toEqual(['family-update-check'])
    bench.disposeAll()
  })

  it('operator late arrival of pluginSections mounts the section via ctx.inject and withdrawal removes it', () => {
    // Given a host that starts without pluginSections and has plugins.section.detail declared
    const bench = makeApplyBench({ hasPluginSections: false, hasOpenSection: false, declareSectionSlot: true })
    cleanups.push(bench.disposeAll)
    expect(bench.sectionRegistrations).toEqual([])
    expect(bench.activeSlots('plugins.section.detail')).toHaveLength(1)

    const ledger = new Map<string, { id: string; source: { getSnapshot(): unknown } }>()
    const registry = {
      register: (registration: { id: string; source: { getSnapshot(): unknown } }) => {
        ledger.set(registration.id, registration)
        return () => { if (ledger.get(registration.id) === registration) ledger.delete(registration.id) }
      },
    }

    // When pluginSections arrives after apply and then withdraws
    act(() => { bench.provideService('pluginSections', registry) })

    // Then ctx.inject mounted the section into the late registry
    expect(ledger.has(PLUGIN_SECTION_ID)).toBe(true)
    expect(ledger.get(PLUGIN_SECTION_ID)?.id).toBe(PLUGIN_SECTION_ID)

    // When the service withdraws (plugin disable / HMR)
    act(() => { bench.withdrawService('pluginSections') })

    // Then the registered section disposer ran and removed it from the ledger
    expect(ledger.size).toBe(0)
    expect(bench.activeSlots('plugins.section.detail')).toHaveLength(1)
  })

  it('user related-entry buttons call openGroup first and fall back to selectEntry when openSection is unavailable', async () => {
    // Given rendered section details for builtin-plugins with openGroup succeeding vs failing
    const selectCalls: string[] = []
    const openCalls: string[] = []
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanups.push(() => { root.unmount() })
    const dict = zh as Record<string, string>
    const t = ((key: string) => dict[key] ?? key) as Parameters<typeof PluginManagerSectionDetail>[0]['t']
    const resolveText = (text: unknown): string => String(text)
    const selectEntry = (id: string): void => { selectCalls.push(id) }

    // When clicking the presets related button while openGroup returns true
    await act(async () => {
      root.render(createElement(PluginManagerSectionDetail, {
        t,
        resolveText,
        selectEntry,
        entryId: BUILTIN_GROUP_ENTRY_ID,
        openGroup: (id: string) => { openCalls.push(id); return true },
      }))
    })
    const presetsButton = host.querySelector<HTMLButtonElement>(`button[data-group-entry="${PRESETS_GROUP_ENTRY_ID}"]`)
    expect(presetsButton?.textContent).toBe('Agent 预设')
    expect(presetsButton?.getAttribute('aria-pressed')).toBe('false')
    expect(host.querySelector('[data-plugin-section-view]')?.getAttribute('data-plugin-section-view')).toBe('plugins')
    await act(async () => { presetsButton?.click() })

    // Then openGroup handled it and selectEntry was not double-invoked
    expect(openCalls).toEqual([PRESETS_GROUP_ENTRY_ID])
    expect(selectCalls).toEqual([])

    // When openGroup reports false (no pluginNavigation) and presets detail is rendered
    await act(async () => {
      root.render(createElement(PluginManagerSectionDetail, {
        t,
        resolveText,
        selectEntry,
        entryId: PRESETS_GROUP_ENTRY_ID,
        openGroup: () => false,
      }))
    })
    const builtinButton = host.querySelector<HTMLButtonElement>(`button[data-group-entry="${BUILTIN_GROUP_ENTRY_ID}"]`)
    expect(builtinButton?.getAttribute('aria-pressed')).toBe('false')
    await act(async () => { builtinButton?.click() })

    // Then selectEntry fallback opened the builtin group
    expect(selectCalls).toEqual([BUILTIN_GROUP_ENTRY_ID])

    // When an unknown entryId is rendered
    await act(async () => {
      root.render(createElement(PluginManagerSectionDetail, {
        t,
        resolveText,
        selectEntry,
        entryId: 'unknown-entry',
        openGroup: () => false,
      }))
    })

    // Then nothing is drawn for an entry this section does not own
    expect(host.innerHTML).toBe('')
  })
})
