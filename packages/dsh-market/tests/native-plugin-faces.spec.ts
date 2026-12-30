import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import {
  bridgeNativePluginFaces,
  getNativePluginFaces,
  installViaOfficialManager,
  listViaOfficialManager,
  type NativePluginManagerService,
  type PluginNavigationService,
} from '../src/client/native-plugin-faces.ts'

describe('official plugin faces bridge', () => {
  it('user gets both official faces once the host publishes them, and loses them when it stops', async () => {
    // Given a host that publishes neither face
    const root = new Context()
    bridgeNativePluginFaces(root as never)
    expect(getNativePluginFaces().manager).toBeNull()
    expect(getNativePluginFaces().navigation).toBeNull()

    // When the host publishes the in-process manager and the Plugins page navigation
    const manager: NativePluginManagerService = { installBundle: async () => ({ ok: true, value: {} }) }
    const navigation: PluginNavigationService = { openBundle: vi.fn() }
    const unprovideManager = root.provide('remote.pluginManager', manager as never)
    const unprovideNavigation = root.provide('pluginNavigation', navigation as never)
    await vi.waitFor(() => {
      expect(getNativePluginFaces().manager).toBe(manager)
      expect(getNativePluginFaces().navigation).toBe(navigation)
    })

    // Then withdrawing the services clears the store again
    await unprovideManager()
    await unprovideNavigation()
    await vi.waitFor(() => {
      expect(getNativePluginFaces().manager).toBeNull()
      expect(getNativePluginFaces().navigation).toBeNull()
    })
  })
})

describe('official install through the remote face', () => {
  it('user gets a green install reported without an error', async () => {
    // Given an official manager that accepts the spec
    const installBundle = vi.fn(async () => ({ ok: true as const, value: {} }))

    // When the store installs through it
    const settled = installViaOfficialManager({ installBundle } as never, 'dsh-tui', 'req-1')

    // Then the call carries the activation choice and the request id, and settles
    await expect(settled).resolves.toBeUndefined()
    expect(installBundle).toHaveBeenCalledWith('dsh-tui', { enabled: true, requestId: 'req-1' })
  })

  it('user gets the manager refusal surfaced as the install error', async () => {
    // Given the official manager refuses the spec
    const manager = {
      installBundle: async () => ({ ok: false as const, error: { code: 'not-a-bundle', message: 'plugin-manager: not a bundle' } }),
    }

    // When the store installs through it
    const settled = installViaOfficialManager(manager as never, 'dsh-tui', 'req-2')

    // Then the manager's own message is what the card reports
    await expect(settled).rejects.toThrow('plugin-manager: not a bundle')
  })
})

describe('official list through the remote face', () => {
  it('user gets installed bundles parsed from the official listBundles answer', async () => {
    // Given an official manager returning bundles in an ok envelope
    const listBundles = vi.fn(async () => ({
      ok: true as const,
      value: { bundles: [{ name: 'dsh-tui', version: '1.2.3', enabled: true }] },
    }))

    // When the store lists bundles through it
    const rows = await listViaOfficialManager({ installBundle: vi.fn(), listBundles })

    // Then one-arg empty options are sent and the row matches InstalledPluginItem
    expect(listBundles).toHaveBeenCalledWith({})
    expect(rows).toEqual([
      {
        id: 'dsh-tui',
        name: 'dsh-tui',
        version: '1.2.3',
        source: { kind: 'npm', spec: 'dsh-tui' },
        installedAt: '',
        enabled: true,
      },
    ])
  })
})
