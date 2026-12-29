import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { apply, type PluginManagerFace } from '../src/client/index.ts'
import type { InstalledPluginItem } from '../src/core/protocol.ts'

const plugin: InstalledPluginItem = {
  id: 'p1', name: 'p1', version: '1.0.0', source: { kind: 'npm', spec: '@scope/p1' }, installedAt: '2026-08-18T00:00:00.000Z', enabled: true,
}

interface Setup {
  face: PluginManagerFace
  slotFace: () => unknown
  slotName: () => string | undefined
  slotNames: () => string[]
  slotOptions: () => Array<{ name: string; id?: string; order?: number }>
  injectedDeps: () => string[][]
  sectionRegistrations: () => string[]
}

function setup(): Setup {
  const connection = { isLoopback: true, rpc: { call: vi.fn() } } as unknown as ConnectionHandle
  const provided = new Map<string, unknown>()
  let slotName: string | undefined
  const slotNames: string[] = []
  const slotOptions: Array<{ name: string; id?: string; order?: number }> = []
  const injectedDeps: string[][] = []
  const sectionRegistrations: string[] = []
  let slotFace: () => unknown = () => undefined
  const pluginSections = {
    register: vi.fn((registration: { id: string }) => {
      sectionRegistrations.push(registration.id)
      return () => {}
    }),
  }
  const ctx = {
    effect: (fn: () => unknown) => { fn(); return () => {} },
    locale: { register: vi.fn(), bind: vi.fn(() => (key: string) => key) },
    get: (name: string) => name === 'connection' ? connection : name === 'pluginSections' ? pluginSections : undefined,
    inject: vi.fn((deps: string[]) => { injectedDeps.push([...deps]) }),
    provide: vi.fn((name: string, value: unknown) => { provided.set(name, value); return () => {} }),
    slots: {
      inject: vi.fn((_name: string, cb: () => unknown) => { cb() }),
      register: vi.fn((options: { name: string; id?: string; order?: number; inject: () => unknown }) => {
        slotName = options.name
        slotNames.push(options.name)
        slotOptions.push({ name: options.name, id: options.id, order: options.order })
        slotFace = options.inject
        return () => {}
      }),
    },
  }
  apply(ctx as unknown as ClientContext)

  const face = provided.get('pluginManager') as PluginManagerFace | undefined
  if (face === undefined) throw new Error('apply() did not provide the pluginManager service')
  return {
    face,
    slotFace,
    slotName: () => slotName,
    slotNames: () => slotNames,
    slotOptions: () => slotOptions,
    injectedDeps: () => injectedDeps,
    sectionRegistrations: () => sectionRegistrations,
  }
}

afterEach(() => { vi.unstubAllGlobals() })

function stubGatewayInstall(): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/install')) return new Response(JSON.stringify({ jobId: 'job-1' }), { status: 200 })
    if (url.includes('/status?job=job-1')) return new Response(JSON.stringify({ job: { phase: 'done', plugin } }), { status: 200 })
    if (url.endsWith('/list')) return new Response(JSON.stringify({ plugins: [plugin] }), { status: 200 })
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 })
  }))
}

describe('pluginManager cordis service', () => {
  it('user gets the pluginManager service with the contract shape on the official update seat', () => {
    // Given the plugin applies against a client context
    const { face, slotFace, slotName, slotNames } = setup()

    // When the service and its slot contribution are read back
    const shape = {
      isLoopback: typeof face.isLoopback,
      list: typeof face.list,
      install: typeof face.install,
      uninstall: typeof face.uninstall,
      status: typeof face.status,
      failures: typeof face.failures,
      checkUpdates: typeof face.checkUpdates,
      onChange: typeof face.onChange,
    }

    // Then the frozen cross-plugin contract is present without the retired agent-presets tab
    expect(shape).toEqual({
      isLoopback: 'boolean', list: 'function', install: 'function', uninstall: 'function',
      status: 'function', failures: 'function', checkUpdates: 'function', onChange: 'function',
    })
    expect(slotFace()).toBe(face)
    expect(slotName()).toBe('plugins.detail.section')
    expect(slotNames()).toEqual(['plugins.tab', 'plugins.detail.section'])
  })

  it('user gets only the built-in plugins tab without read-only agent presets or duplicate groups', () => {
    // Given the plugin applies on a host that publishes pluginSections
    const { slotOptions, injectedDeps, sectionRegistrations } = setup()

    // When the registered slots and service injections are read back
    const tabs = slotOptions().filter(slot => slot.name === 'plugins.tab').map(({ id, order }) => ({ id, order }))

    // Then only the built-in plugins tab remains
    expect(tabs).toEqual([{ id: 'builtin-plugins', order: 20 }])
    expect(slotOptions().some(slot => slot.name === 'plugins.section.detail')).toBe(false)
    expect(injectedDeps().some(deps => deps.includes('pluginSections'))).toBe(false)
    expect(sectionRegistrations()).toEqual([])
  })

  it('user mutations notify onChange listeners after a successful gateway install', async () => {
    // Given a loopback gateway install response and a subscribed listener
    stubGatewayInstall()
    const { face } = setup()
    const seen: string[] = []
    face.onChange(() => { seen.push('changed') })

    // When an install succeeds
    await face.install('@scope/p1')

    // Then subscribers are notified
    expect(seen).toEqual(['changed'])
  })

  it('operator delegates uninstall and setEnabled to the official Plugins page', async () => {
    // Given the retired mutator routes are gone
    const { face } = setup()

    // When a legacy consumer calls uninstall, setEnabled, or failures
    await expect(face.uninstall('p1')).rejects.toThrow('official Plugins page')
    await expect(face.setEnabled('p1', false)).rejects.toThrow('official Plugins page')
    // Then uninstall/setEnabled reject and failures returns an empty snapshot
    await expect(face.failures()).resolves.toEqual({ items: [], pluginRoot: '', safeMode: false })
  })

  it('user listeners stay independent: a throwing one does not block the rest or a failed mutation', async () => {
    // Given one listener throws and another records
    let fail = true
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/install')) {
        return fail
          ? new Response(JSON.stringify({ error: 'install failed' }), { status: 500 })
          : new Response(JSON.stringify({ jobId: 'job-1' }), { status: 200 })
      }
      return new Response(JSON.stringify({ job: { phase: 'done', plugin } }), { status: 200 })
    }))
    const { face } = setup()
    const seen: string[] = []
    face.onChange(() => { throw new Error('consumer listener failure') })
    face.onChange(() => { seen.push('changed') })

    // When an install fails and then a later one succeeds
    await expect(face.install('@scope/p1')).rejects.toThrow('install failed')
    const afterFailure = [...seen]
    fail = false
    await face.install('@scope/p1')

    // Then the failure did not notify and the throwing listener did not stop the sibling
    expect(afterFailure).toEqual([])
    expect(seen).toEqual(['changed'])
  })

  it('user who unsubscribes stops receiving mutation notifications', async () => {
    // Given a subscribed listener that then unsubscribes
    stubGatewayInstall()
    const { face } = setup()
    const seen: string[] = []
    const off = face.onChange(() => { seen.push('changed') })
    off()

    // When a mutation succeeds afterwards
    await face.install('@scope/p1')

    // Then no notification arrives
    expect(seen).toEqual([])
  })
})
