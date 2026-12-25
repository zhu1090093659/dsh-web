






import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { Config, createApply } from '../src/index.ts'
import { HostStore } from '../src/store.ts'
import { createTestSecretVault, memorySecretKeyStore } from './helpers/secret-vault.ts'

const apply = createApply(() => new HostStore(undefined, undefined, createTestSecretVault(memorySecretKeyStore())))

/** Symbol protocol the loader uses to commit volatile values; this test stands in for the loader. */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')


interface RecordedSurfaces {
  routes: string[]
  tools: string[]
  sections: string[]
  upgrades: number
  routeRegistrations: number
  routeDisposals: number
  upgradeRegistrations: number
  upgradeDisposals: number
  toolRegistrations: number
  toolDisposals: number
}


interface FakeHost {
  ctx: Context
  recorded: RecordedSurfaces

  emit: (event: string) => void

  teardown: () => void
}


function register(log: string[], name: string, onRegister?: () => void, onDispose?: () => void): () => void {
  log.push(name)
  onRegister?.()
  return () => {
    const at = log.indexOf(name)
    if (at >= 0) log.splice(at, 1)
    onDispose?.()
  }
}






function fakeHost(profileEntryConfig?: Record<string, unknown>): FakeHost {
  const recorded: RecordedSurfaces = {
    routes: [],
    tools: [],
    sections: [],
    upgrades: 0,
    routeRegistrations: 0,
    routeDisposals: 0,
    upgradeRegistrations: 0,
    upgradeDisposals: 0,
    toolRegistrations: 0,
    toolDisposals: 0,
  }
  const disposers: Array<() => void> = []
  const listeners = new Map<string, Array<() => void>>()
  const ctx = {
    fiber: { entry: profileEntryConfig === undefined ? undefined : { options: { config: profileEntryConfig } } },
    effect: (fn: () => unknown) => {
      const result = fn()
      const release = typeof result === 'function' ? result as () => void : () => {}
      let released = false
      // cordis runs an effect immediately, returns its disposer, and releases it again on fiber unload.
      const dispose = () => {
        if (released) return
        released = true
        release()
      }
      disposers.push(dispose)
      return dispose
    },
    on: (event: string, listener: () => void) => {
      const held = listeners.get(event) ?? []
      held.push(listener)
      listeners.set(event, held)
    },
    systemPrompt: {
      section: (options: { name: string }) => register(recorded.sections, options.name),
    },
    webServer: {
      register: (route: { path: string }) => register(
        recorded.routes,
        route.path,
        () => { recorded.routeRegistrations += 1 },
        () => { recorded.routeDisposals += 1 },
      ),
      registerUpgrade: () => {
        recorded.upgrades += 1
        recorded.upgradeRegistrations += 1
        return () => {
          recorded.upgrades -= 1
          recorded.upgradeDisposals += 1
        }
      },
    },
    tools: {
      register: (tool: { name: string }) => register(
        recorded.tools,
        tool.name,
        () => { recorded.toolRegistrations += 1 },
        () => { recorded.toolDisposals += 1 },
      ),
    },
  }
  return {
    ctx: ctx as unknown as Context,
    recorded,
    emit: (event) => {
      for (const listener of listeners.get(event) ?? []) listener()
    },
    teardown: () => {
      for (const dispose of disposers.splice(0).reverse()) dispose()
    },
  }
}


const homes: string[] = []

const originalDshHome = process.env.DSH_HOME






function useDshHome(hosts: Array<Record<string, unknown>> = []): string {
  const home = mkdtempSync(join(tmpdir(), 'dsh-ssh-settings-'))
  homes.push(home)
  if (hosts.length > 0) writeFileSync(join(home, 'dsh-ssh.json'), JSON.stringify({ version: 1, hosts }), 'utf8')
  process.env.DSH_HOME = home
  return home
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
})

describe('dsh-ssh host surfaces follow the plugin config', () => {
  it('operator gets a generated settings page because every configurable field is volatile', () => {

    // Given the plugin Config schema the Host projects the entry's settings form from
    const schema = Config as unknown as { dict: Record<string, { meta: { volatile?: boolean } }> }


    // When the Host reads each field's declared live-update metadata
    const declared = Object.entries(schema.dict).map(([field, node]) => [field, node.meta.volatile === true])


    // Then every field is volatile, which is what puts it on that page and lets an edit land live
    expect(declared).toEqual([
      ['announceToAgent', true],
      ['enabled', true],
      ['terminalFontFamily', true],
      ['connectTimeoutMs', true],
      ['showLocalDeviceName', true],
      ['sessionRowMeta', true],
      ['remoteProjectsAutoRefresh', true],
      ['showSidebarDeviceSelector', true],
    ])
  })

  it('operator gets routes and tools but no announcement from the schema defaults', () => {

    // Given a profile entry that declares no config
    useDshHome()
    const host = fakeHost()


    // When the plugin applies
    apply(host.ctx, Config({}))


    // Then the routes, their terminal upgrade and the tools are registered, and the prompt stays clean
    expect(host.recorded.routes.length).toBeGreaterThan(0)
    expect(host.recorded.upgrades).toBe(2)
    expect(host.recorded.tools).toEqual([
      'ssh_list', 'ssh_exec', 'ssh_upload', 'ssh_download', 'ssh_tunnel', 'ssh_cluster',
    ])
    expect(host.recorded.sections).toEqual([])
    host.teardown()
  })

  it('operator gets no surface when the config disables the plugin', () => {

    // Given a profile entry that turns the master switch off
    useDshHome()
    const host = fakeHost({ enabled: false })


    // When the plugin applies
    apply(host.ctx, Config({ enabled: false }))


    // Then nothing is registered
    expect(host.recorded).toMatchObject({ routes: [], tools: [], sections: [], upgrades: 0 })
    host.teardown()
  })

  it('operator loses and regains every surface when the settings edit lands without a remount', () => {

    // Given a running instance whose config was resolved from the schema defaults
    useDshHome()
    const host = fakeHost()
    const config = Config({})
    apply(host.ctx, config)
    const reference = config.enabled as unknown as Record<symbol, (next: boolean) => void>


    // When the Host commits enabled false and announces the volatile update
    reference[VOLATILE_WRITE](false)
    host.emit('loader/volatile-update')


    // Then every surface is gone
    expect(host.recorded).toMatchObject({ routes: [], tools: [], sections: [], upgrades: 0 })


    reference[VOLATILE_WRITE](true)
    host.emit('loader/volatile-update')


    expect(host.recorded.routes.length).toBeGreaterThan(0)
    expect(host.recorded.tools.length).toBe(6)
    host.teardown()
  })

  it('operator keeps an existing host store reachable when the deployment seeded the plugin disabled', () => {

    // Given an entry seeded disabled by an inherited bundle layer, a profile that never set the switch, and hosts on disk
    useDshHome([{ alias: 'web-01', host: '192.168.1.10', port: 22, user: 'root', auth: { kind: 'password', password: 'pw' } }])
    const host = fakeHost({})


    // When the plugin applies with the seeded config
    apply(host.ctx, Config({ enabled: false }))


    // Then the surfaces stay up so the existing hosts keep working (issue #1250)
    expect(host.recorded.routes.length).toBeGreaterThan(0)
    host.teardown()
  })

  it('operator wins over the legacy seed when the profile itself disabled the plugin', () => {

    // Given hosts on disk and a profile row that explicitly sets enabled false
    useDshHome([{ alias: 'web-01', host: '192.168.1.10', port: 22, user: 'root', auth: { kind: 'password', password: 'pw' } }])
    const host = fakeHost({ enabled: false })


    // When the plugin applies
    apply(host.ctx, Config({ enabled: false }))


    // Then the explicit switch stands and no surface is registered
    expect(host.recorded).toMatchObject({ routes: [], tools: [], sections: [], upgrades: 0 })
    host.teardown()
  })

  it('operator gets the announcement section only when the config asks for it', () => {

    // Given a profile entry that opts into the agent announcement
    useDshHome()
    const host = fakeHost({ announceToAgent: true })


    // When the plugin applies
    apply(host.ctx, Config({ announceToAgent: true }))


    // Then the prompt section carries the plugin guidance under the stable name
    expect(host.recorded.sections).toEqual(['plugin:dsh-ssh'])
    host.teardown()
  })

  it('operator editing any live display or remote-project setting never tears down routes, upgrade, or tools', () => {

    // Given a running instance with active routes, terminal upgrade, and tools
    useDshHome()
    const host = fakeHost()
    const config = Config({})
    apply(host.ctx, config)
    const initialRoutes = host.recorded.routeRegistrations
    const initialUpgrades = host.recorded.upgradeRegistrations
    const initialTools = host.recorded.toolRegistrations


    // When the operator edits terminalFontFamily and connectTimeoutMs through volatile references
    const fontRef = config.terminalFontFamily as unknown as Record<symbol, (next: string) => void>
    const timeoutRef = config.connectTimeoutMs as unknown as Record<symbol, (next: number) => void>
    const localDeviceRef = config.showLocalDeviceName as unknown as Record<symbol, (next: boolean) => void>
    const rowMetaRef = config.sessionRowMeta as unknown as Record<symbol, (next: 'none') => void>
    const autoRefreshRef = config.remoteProjectsAutoRefresh as unknown as Record<symbol, (next: boolean) => void>
    const sideSelectorRef = config.showSidebarDeviceSelector as unknown as Record<symbol, (next: boolean) => void>
    fontRef[VOLATILE_WRITE]('"JetBrains Mono", monospace')
    host.emit('loader/volatile-update')
    timeoutRef[VOLATILE_WRITE](45_000)
    host.emit('loader/volatile-update')
    localDeviceRef[VOLATILE_WRITE](true)
    host.emit('loader/volatile-update')
    rowMetaRef[VOLATILE_WRITE]('none')
    host.emit('loader/volatile-update')
    autoRefreshRef[VOLATILE_WRITE](true)
    host.emit('loader/volatile-update')
    sideSelectorRef[VOLATILE_WRITE](false)
    host.emit('loader/volatile-update')


    // Then none of the mounted routes, terminal upgrade, or tools were disposed or re-registered
    expect(host.recorded.routeDisposals).toBe(0)
    expect(host.recorded.upgradeDisposals).toBe(0)
    expect(host.recorded.toolDisposals).toBe(0)
    expect(host.recorded.routeRegistrations).toBe(initialRoutes)
    expect(host.recorded.upgradeRegistrations).toBe(initialUpgrades)
    expect(host.recorded.toolRegistrations).toBe(initialTools)
    host.teardown()
  })

  it('operator toggling announceToAgent updates only the prompt section and leaves live routes untouched', () => {

    // Given an enabled instance starting with announceToAgent disabled
    useDshHome()
    const host = fakeHost()
    const config = Config({})
    apply(host.ctx, config)
    const announceRef = config.announceToAgent as unknown as Record<symbol, (next: boolean) => void>
    expect(host.recorded.sections).toEqual([])


    // When announceToAgent flips to true and back to false
    announceRef[VOLATILE_WRITE](true)
    host.emit('loader/volatile-update')
    expect(host.recorded.sections).toEqual(['plugin:dsh-ssh'])

    announceRef[VOLATILE_WRITE](false)
    host.emit('loader/volatile-update')


    // Then the prompt section follows the toggle while routes, upgrade, and tools stay continuously mounted
    expect(host.recorded.sections).toEqual([])
    expect(host.recorded.routeDisposals).toBe(0)
    expect(host.recorded.upgradeDisposals).toBe(0)
    expect(host.recorded.toolDisposals).toBe(0)
    host.teardown()
  })
})
