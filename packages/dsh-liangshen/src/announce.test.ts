
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { bundledPresetDir, resolveConfig } from '../src/index.ts'

interface FakeRegistration {
  definition: PresetDefinition
  released: boolean
}

interface FakeHost {
  ctx: never
  sections: { name: string, order: number, text: string }[]
  declarations: FakeRegistration[]
  warnings: string[]
  unload(): Promise<void>
  commit(): void
  publishRegistry(): void
}

function makeHost(options: { withRegistry?: boolean, deferRegistry?: boolean } = {}): FakeHost {
  const sections: FakeHost['sections'] = []
  const declarations: FakeRegistration[] = []
  const warnings: string[] = []
  const effects: unknown[] = []
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>()
  const injectCallbacks = new Map<string, (() => void)[]>()
  const registry = options.withRegistry === false ? undefined : {
    register: async (definition: PresetDefinition) => {
      const record: FakeRegistration = { definition, released: false }
      declarations.push(record)
      return async () => { record.released = true }
    },
  }
  const published = { registry: options.deferRegistry === true ? undefined : registry }
  const ctx = {
    systemPrompt: {
      section: (spec: { name: string, order: number, text: string }) => {
        sections.push(spec)
        return () => {}
      },
    },
    effect: (fn: () => unknown) => {
      const disposer = fn()
      effects.push(disposer)
      return disposer
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => { listeners.set(event, (listeners.get(event) ?? []).filter(entry => entry !== listener)) }
    },
    inject: (deps: string[], callback: () => void) => {
      for (const dep of deps) {
        const list = injectCallbacks.get(dep) ?? []
        list.push(callback)
        injectCallbacks.set(dep, list)
      }
    },
    get: (name: string) => (name === 'agentPresets' ? published.registry : undefined),
    logger: { warn: (message: string) => { warnings.push(message) }, info: () => {} },
  }
  return {
    ctx: ctx as never,
    sections,
    declarations,
    warnings,
    async unload() {
      for (const disposer of effects.splice(0)) {
        if (typeof disposer === 'function') await (disposer as () => unknown)()
      }
    },
    commit() {
      for (const listener of listeners.get('loader/volatile-update') ?? []) listener([])
    },
    publishRegistry() {
      published.registry = registry
      for (const callback of injectCallbacks.get('agentPresets') ?? []) callback()
    },
  }
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 64; turn += 1) await Promise.resolve()
}

const mounted: FakeHost[] = []

afterEach(async () => {
  for (const host of mounted.splice(0)) await host.unload()
})

async function mount(
  config?: Record<string, unknown>,
  options: { withRegistry?: boolean, deferRegistry?: boolean } = {},
): Promise<{ mod: typeof import('../src/index.ts'), host: FakeHost }> {
  vi.resetModules()
  const mod = await import('../src/index.ts')
  const host = makeHost(options)
  mounted.push(host)
  mod.apply(host.ctx, config as never)
  await settle()
  return { mod, host }
}

describe('dsh-liangshen announcement (issue #839)', () => {
  it('operator keeps the announcement off until the schema default is changed', async () => {
    // Given the shipped Config schema, When the operator reads its defaults,
    // Given the shipped Config schema, When the operator reads its defaults,
    // Then the announcement stays off while the plugin itself stays enabled.
    vi.resetModules()
    const mod = await import('../src/index.ts')
    expect(resolveConfig(mod.Config({}))).toMatchObject({ announceToAgent: false, enabled: true })
  })

  it('operator turns the announcement on and the section carries the guidance', async () => {
    // Given a config that announces the plugin, When the operator activates
    // Given a config that announces the plugin, When the operator activates
    // it, Then one system-prompt section carries the guidance text.
    const { mod, host } = await mount({ announceToAgent: true })
    expect(host.sections.length).toBe(1)
    expect(host.sections[0]?.name).toBe('plugin:dsh-liangshen')
    expect(host.sections[0]?.text).toBe(mod.LIANGSHEN_GUIDANCE)
    expect(host.sections[0]?.text).toContain('以当前工具目录和宿主 SDK 为准')
    expect(host.sections[0]?.text).not.toMatch(/反思熔断|最多2-3轮/)
  })

  it('operator keeps every prompt clean under the default config', async () => {
    // Given an activation with no config at all, When the operator mounts the
    // Given an activation with no config at all, When the operator mounts the
    // plugin, Then no announcement section registers.
    const { host } = await mount(undefined)
    expect(host.sections.length).toBe(0)
  })
})

describe('dsh-liangshen preset declaration', () => {
  it('operator gets the bundled preset declared at activation and released on unload', async () => {
    // Given a host whose registry is mounted, When the operator activates the
    // Given a host whose registry is mounted, When the operator activates the
    // plugin, Then the shipped preset is declared and unload releases it.
    const { host } = await mount(undefined)
    expect(host.declarations.length).toBe(1)
    const { definition } = host.declarations[0]!
    expect(definition.id).toBe('liangshen')
    expect(definition.name).toBe('梁神模式')
    expect(definition.order).toBe(4)
    expect(definition.plugins.length).toBeGreaterThan(20)
    for (const plugin of definition.plugins) {
      if ((plugin.name ?? '').startsWith('file:')) expect(plugin.name).toContain('presets')
    }
    await host.unload()
    expect(host.declarations[0]?.released).toBe(true)
  })

  it('operator gets the committed settings applied to the rows they shape', async () => {
    // Given a committed presentation, When the operator activates the plugin,
    // Given a committed presentation, When the operator activates the plugin,
    // Then the declared tool-catalog row carries it.
    const { host } = await mount({ presentation: 'native' })
    const rows = host.declarations[0]!.definition.plugins as readonly { id?: string, config?: Record<string, unknown> }[]
    expect(rows.find(row => row.id === 'tool-catalog')?.config?.['presentation']).toBe('native')
    expect(rows.find(row => row.id === 'guard')).toBeUndefined()
  })

  it('operator keeps the roster and the prompt untouched while the master switch is off', async () => {
    // Given a disabled row that still asks for the announcement, When the
    // Given a disabled row that still asks for the announcement, When the
    // operator activates it, Then nothing is declared and nothing is announced.
    const { host } = await mount({ enabled: false, announceToAgent: true })
    expect(host.declarations.length).toBe(0)
    expect(host.sections.length).toBe(0)
  })

  it('operator sees a committed settings write re-declare the preset', async () => {
    // Given a running row whose volatile references the Host commits into,
    // When the operator writes a new presentation and the Loader announces it,
    // Then the preset is declared again and the previous declaration released.
    vi.resetModules()
    const mod = await import('../src/index.ts')
    let presentation = 'ptc'
    let announceToAgent = false
    const host = makeHost()
    mounted.push(host)
    mod.apply(host.ctx, {
      presentation: { get: () => presentation } as never,
      announceToAgent: { get: () => announceToAgent } as never,
    })
    await settle()
    expect(host.declarations.length).toBe(1)

    presentation = 'native'
    announceToAgent = true
    host.commit()
    await settle()
    expect(host.declarations.length).toBe(2)
    expect(host.declarations[0]?.released).toBe(true)
    const rows = host.declarations[1]!.definition.plugins as readonly { id?: string, config?: Record<string, unknown> }[]
    expect(rows.find(row => row.id === 'tool-catalog')?.config?.['presentation']).toBe('native')
    expect(host.sections.length).toBe(1)
  })

  it('operator gets a burst of settings writes settled on the last one', async () => {
    // Given a running row and two committed writes in a row, When the operator
    // Given a running row and two committed writes in a row, When the operator
    // lets the declaration queue drain, Then one live declaration holds the
    vi.resetModules()
    const mod = await import('../src/index.ts')
    let presentation = 'ptc'
    const host = makeHost()
    mounted.push(host)
    mod.apply(host.ctx, { presentation: { get: () => presentation } as never })
    await settle()
    presentation = 'native'
    host.commit()
    presentation = 'ptc'
    host.commit()
    await settle()
    const live = host.declarations.filter(record => !record.released)
    expect(live.length).toBe(1)
    const rows = live[0]!.definition.plugins as readonly { id?: string, config?: Record<string, unknown> }[]
    expect(rows.find(row => row.id === 'tool-catalog')?.config?.['presentation']).toBe('ptc')
  })

  it('operator keeps a registry-less deployment running with a warning', async () => {
    // Given a deployment that composes no agent-preset registry, When the
    // Given a deployment that composes no agent-preset registry, When the
    // operator activates the plugin, Then it warns instead of failing.
    const { host } = await mount(undefined, { withRegistry: false })
    expect(host.declarations.length).toBe(0)
    expect(host.warnings.join('\n')).toContain('agent-preset registry is unavailable')
  })

  // The registry may publish after this row activates. `ctx.inject` recovers
  // without hard-injecting, which would block registry-less deployments from booting.
  it('operator gets the preset declared when the registry appears after activation', async () => {
    // Given a cold start where the registry is not published yet at activation
    const { host } = await mount(undefined, { deferRegistry: true })
    // When the plugin activates before the service exists
    // Then nothing is declared yet, and the operator is told why
    expect(host.declarations.length).toBe(0)
    expect(host.warnings.join('\n')).toContain('agent-preset registry is unavailable')

    host.publishRegistry()
    await settle()
    const live = host.declarations.filter(record => !record.released)
    expect(live.length).toBe(1)
  })

  it('operator keeps running when the registry never appears', async () => {
    // Given a deployment that composes no registry at all, When the late-arrival
    // Given a deployment that composes no registry at all, When the late-arrival
    // edge never fires, Then the plugin stays mounted and declares nothing --
    const { host } = await mount(undefined, { withRegistry: false })
    host.publishRegistry()
    await settle()
    expect(host.declarations.length).toBe(0)
    expect(host.sections.length).toBe(0)
  })

  it('operator does not get a redundant re-declaration when the registry was already up', async () => {
    // Given a warm start where the registry is already present at activation
    const { host } = await mount(undefined)
    expect(host.declarations.length).toBe(1)
    // When the inject edge fires (it does so asynchronously even for an
    host.publishRegistry()
    await settle()
    // Then the live declaration is the same one: the recovery edge acts only on
    expect(host.declarations.length).toBe(1)
    expect(host.declarations.filter(record => !record.released).length).toBe(1)
  })

  it('operator gets no declaration when a write lands while the row unloads', async () => {
    // Given an unloaded row, When a settings write still reaches its
    // Given an unloaded row, When a settings write still reaches its
    // listener, Then no preset is declared for it.
    const { host } = await mount(undefined)
    await host.unload()
    host.commit()
    await settle()
    expect(host.declarations.filter(record => !record.released).length).toBe(0)
  })

  it('operator has the bundled preset directory holding the composition', () => {
    // Given the installed package, When the operator reads the bundled preset
    // Given the installed package, When the operator reads the bundled preset
    // directory, Then it names the presets tree.
    expect(bundledPresetDir()).toContain('presets')
  })
})

describe('dsh-liangshen preset parse reuse', () => {
  const rowsOf = (host: FakeHost, index: number) =>
    host.declarations[index]!.definition.plugins as readonly { id?: string, config?: Record<string, unknown>, disabled?: unknown }[]

  it('operator gets every settings re-arm served by the one parse of the activation', async () => {
    // Given a running row whose presentation the Host commits into
    vi.resetModules()
    const mod = await import('../src/index.ts')
    let presentation = 'ptc'
    const host = makeHost()
    mounted.push(host)
    mod.apply(host.ctx, { presentation: { get: () => presentation } as never })
    await settle()
    expect(host.declarations.length).toBe(1)

    // When the operator commits a new presentation
    presentation = 'native'
    host.commit()
    await settle()

    // Then the row the setting shapes follows the write, and the row it does
    const catalogOf = (index: number) => rowsOf(host, index).find(row => row.id === 'tool-catalog')?.config?.['presentation']
    expect(catalogOf(1)).toBe('native')
    expect(rowsOf(host, 1).find(row => row.id === 'persona')).toBe(rowsOf(host, 0).find(row => row.id === 'persona'))

    expect(catalogOf(0)).toBe('ptc')
    expect(rowsOf(host, 0).find(row => row.id === 'tool-registry-ptc')?.disabled).toBe(false)
    expect(rowsOf(host, 1).find(row => row.id === 'tool-registry-ptc')?.disabled).toBe(true)

    presentation = 'ptc'
    host.commit()
    await settle()

    expect(host.declarations.length).toBe(3)
    expect(catalogOf(2)).toBe('ptc')
    expect(host.declarations[2]?.definition).toEqual(host.declarations[0]?.definition)
    expect(host.declarations.filter(record => !record.released).length).toBe(1)
    // The registry receives a fresh definition; only parsed rows are shared.
    expect(host.declarations[1]?.definition).not.toBe(host.declarations[0]?.definition)
  })
})
