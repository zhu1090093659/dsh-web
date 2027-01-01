// @vitest-environment jsdom

import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { apply, inject } from '../src/client/index.ts'
import { setTelemetryOptedOut } from '../src/client/telemetry.ts'
import type { WebUiSettingsBinder } from '../src/client/compat-settings-scope.ts'

interface SlotEntry {
  options: Record<string, unknown>
  component: unknown
}

function makeSlots() {
  const injected: string[] = []
  const entries: SlotEntry[] = []
  const listeners = new Map<string, Set<() => void>>()
  const injectionDisposers: Array<() => void> = []

  const notify = (key: string): void => {
    for (const listener of [...(listeners.get(key) ?? [])]) listener()
  }

  const slots = {
    inject: (key: string, callback: () => () => void) => {
      injected.push(key)
      const dispose = callback()
      injectionDisposers.push(dispose)
      return dispose
    },
    spec: (key: string) => ({ name: key, kind: 'keyed', scope: 'root' }),
    subscribe: (key: string, listener: () => void) => {
      const set = listeners.get(key) ?? new Set<() => void>()
      listeners.set(key, set)
      set.add(listener)
      return () => { set.delete(listener) }
    },
    entries: (key: string) => entries.filter(entry => entry.options.name === key),
    register: (options: Record<string, unknown>, component: unknown) => {
      const entry: SlotEntry = { options, component }
      entries.push(entry)
      notify(String(options.name))
      return () => {
        const index = entries.indexOf(entry)
        if (index < 0) return
        entries.splice(index, 1)
        notify(String(options.name))
      }
    },
  }

  return {
    slots,
    injected,
    entries,
    disposeInjections: () => {
      for (const dispose of injectionDisposers.splice(0)) dispose()
    },
  }
}

function makeForms() {
  const requests: string[] = []
  const snapshot: ConfigFormSnapshot<{ enabled: boolean }> = {
    status: 'ready',
    value: { enabled: true },
    base: undefined,
    user: { enabled: true },
    revision: 1,
    writable: true,
  }
  const form: ConfigForm<{ enabled: boolean }> = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    set: async () => true,
    unset: async () => true,
    mutate: async () => true,
  }
  return {
    requests,
    forms: {
      get: (entryId: string) => {
        requests.push(entryId)
        return form
      },
      describe: () => ({
        getSnapshot: () => ({
          status: 'ready',
          view: { namespaces: [{ ns: 'web-ui-task-board' }], writable: true, hasDocument: true },
          error: null,
        }),
        subscribe: () => () => {},
        ensure: async () => {},
        acceptView: () => {},
      }),
    },
  }
}

const apps: Context[] = []
const cleanupSlots: Array<() => void> = []

beforeEach(() => {
  setTelemetryOptedOut(true)
})

afterEach(async () => {
  for (const app of apps.splice(0)) await app.fiber.dispose()
  for (const dispose of cleanupSlots.splice(0)) dispose()
  localStorage.clear()
})

describe('web-ui-settings client registration', () => {
  it('user client apply mounts the stable parent section, Web Plugins child and native binder services', async () => {
    // Given a Cordis client context carrying native slots, locale, configForms and remote
    const app = new Context()
    apps.push(app)
    const slotHarness = makeSlots()
    cleanupSlots.push(slotHarness.disposeInjections)
    const { forms, requests } = makeForms()
    app.provide('slots', slotHarness.slots)
    app.provide('locale', { register: () => () => {}, bind: () => (key: string) => key })
    app.provide('configForms', forms)
    app.provide('remote', { settings: { mutate: async () => ({ ok: true }) } })

    // When the client plugin applies in its own fiber
    let binder: WebUiSettingsBinder | undefined
    const fiber = app.inject(['slots', 'locale', 'configForms', 'remote'], (sctx) => {
      apply(sctx)
      binder = sctx.get('webUiSettings')
    })
    await fiber

    // Then the three native slot injections ran and registered the expected tree
    expect(inject).toEqual(['slots', 'locale', 'configForms', 'remote', 'remote:settings'])
    expect(slotHarness.injected).toEqual(['settings.section', 'plugins.bundle.settings', 'settings.section.icon'])
    const registered = slotHarness.entries.map(entry => entry.options)
    expect(registered.find(entry => entry.name === 'settings.section')).toMatchObject({
      id: 'web-ui-plugins',
      order: 110,
      children: { 'web-ui.extension': { kind: 'keyed', scope: 'root' } },
    })
    const child = registered.find(entry => entry.name === 'web-ui.extension')
    expect(child).toMatchObject({
      key: 'web-ui-plugins',
      children: { 'web-ui.plugin.item': { kind: 'list', scope: 'root' } },
    })
    expect(child).not.toHaveProperty('id')
    expect(child).not.toHaveProperty('order')
    expect(child).not.toHaveProperty('label')
    expect(registered.some(entry => entry.name === 'plugins.bundle.config')).toBe(false)

    // When a family card uses the published binder, it resolves via the provided native configForms
    const bound = binder?.bind<{ enabled: boolean }>({ namespace: 'task-board' })
    expect(requests).toEqual(['web-ui-task-board'])
    expect(bound?.getSnapshot().value).toEqual({ enabled: true })

    // And unloading the plugin fiber removes the integrated page entry cleanly
    await fiber.dispose()
    slotHarness.disposeInjections()
    expect(slotHarness.entries).toEqual([])
  })
})
