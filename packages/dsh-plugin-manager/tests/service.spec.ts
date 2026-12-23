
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
  rpcCall: ReturnType<typeof vi.fn>
}

function setup(): Setup {
  const rpcCall = vi.fn(async (channel: string, endpoint: string) => {
    if (channel === '/plugin-installer') {
      if (endpoint === 'install' || endpoint === 'update' || endpoint === 'set-enabled') return { ok: true as const, value: { plugin } }
      if (endpoint === 'uninstall') return { ok: true as const, value: { plugins: [] } }
      if (endpoint === 'list') return { ok: true as const, value: { plugins: [plugin] } }
      if (endpoint === 'status') return { ok: true as const, value: { progress: { kind: 'idle', stage: 'fetch' } } }
      if (endpoint === 'check-updates') return { ok: true as const, value: { updates: [] } }
    }
    return { ok: false as const, error: { code: 'unknown', message: 'unexpected call' } }
  })
  const connection = { isLoopback: true, rpc: { call: rpcCall } } as unknown as ConnectionHandle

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
    rpcCall,
  }
}

afterEach(() => { vi.unstubAllGlobals() })

function stubOfficialMode(): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ official: true }), { status: 200 })))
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

    // Then the frozen cross-plugin contract is present, the update patch shares
    expect(shape).toEqual({
      isLoopback: 'boolean', list: 'function', install: 'function', uninstall: 'function',
      status: 'function', failures: 'function', checkUpdates: 'function', onChange: 'function',
    })
    expect(slotFace()).toBe(face)
    expect(slotName()).toBe('plugins.detail.section')
    expect(slotNames()).toEqual(['plugins.tab', 'plugins.tab', 'plugins.detail.section'])
  })

  it('user gets the built-in plugins and agent presets tabs without duplicate plugin manager groups', () => {
    // Given the plugin applies on a host that publishes pluginSections
    const { slotOptions, injectedDeps, sectionRegistrations } = setup()

    // When the registered slots and service injections are read back
    const tabs = slotOptions().filter(slot => slot.name === 'plugins.tab').map(({ id, order }) => ({ id, order }))

    // Then only the two official tabs remain, with no custom group section or detail occupant
    expect(tabs).toEqual([
      { id: 'builtin-plugins', order: 20 },
      { id: 'agent-presets', order: 30 },
    ])
    expect(slotOptions().some(slot => slot.name === 'plugins.section.detail')).toBe(false)
    expect(injectedDeps().some(deps => deps.includes('pluginSections'))).toBe(false)
    expect(sectionRegistrations()).toEqual([])
  })

  it('user mutations notify onChange listeners after a successful install and uninstall', async () => {
    // Given the official channel is selected and a listener is subscribed
    stubOfficialMode()
    const { face } = setup()
    const seen: string[] = []
    face.onChange(() => { seen.push('changed') })

    // When an install and then an uninstall succeed
    // When an install and then an uninstall succeed
    await face.install('@scope/p1')
    await face.uninstall('p1')

    expect(seen).toEqual(['changed', 'changed'])
  })

  it('operator list reads the in-process official channel when desktop mode is indeterminate', async () => {
    // Given the gateway reports an indeterminate mode (desktop runtimes)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ official: null }), { status: 200 })))
    const { face, rpcCall } = setup()

    // When the face lists the installed plugins
    const listed = await face.list()

    // Then the row came from the official installer channel, not the gateway
    expect(listed).toEqual([plugin])
    expect(rpcCall).toHaveBeenCalledWith('/plugin-installer', 'list', {})
  })

  it('user listeners stay independent: a throwing one does not block the rest or a failed mutation', async () => {
    // Given one listener throws and another records
    stubOfficialMode()
    const { face, rpcCall } = setup()
    const seen: string[] = []
    face.onChange(() => { throw new Error('consumer listener failure') })
    face.onChange(() => { seen.push('changed') })

    // When an install fails and then a later one succeeds
    // When an install fails and then a later one succeeds
    rpcCall.mockImplementationOnce(async () => ({ ok: false as const, error: { code: 'boom', message: 'install failed' } }))
    await expect(face.install('@scope/p1')).rejects.toThrow('install failed')
    const afterFailure = [...seen]
    await face.install('@scope/p1')

    expect(afterFailure).toEqual([])
    expect(seen).toEqual(['changed'])
  })

  it('user who unsubscribes stops receiving mutation notifications', async () => {
    // Given a subscribed listener that then unsubscribes
    // Given a subscribed listener that then unsubscribes
    stubOfficialMode()
    const { face } = setup()
    const seen: string[] = []
    const off = face.onChange(() => { seen.push('changed') })
    off()

    // When a mutation succeeds afterwards
    await face.install('@scope/p1')

    expect(seen).toEqual([])
  })
})
