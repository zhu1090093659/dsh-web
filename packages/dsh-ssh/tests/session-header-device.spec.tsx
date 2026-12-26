// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import type { RemoteDeviceSnapshot } from '../src/protocol.ts'
import type { RemoteProjectsStreamConnection } from '../src/client/api.ts'
import { RemoteProjectsController, type RemoteProjectsApi } from '../src/client/remote-projects/controller.ts'
import { RemoteSessionDeviceChip } from '../src/client/remote-projects/session-header-device.tsx'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
const controllers: RemoteProjectsController[] = []

afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount() })
  for (const ctrl of controllers.splice(0)) ctrl.dispose()
  document.body.replaceChildren()
})

function makeDevice(overrides: Partial<RemoteDeviceSnapshot> = {}): RemoteDeviceSnapshot {
  return {
    alias: 'pve',
    host: '192.168.50.5',
    user: 'root',
    port: 22,
    enabled: true,
    status: 'online',
    platform: 'linux',
    dshAvailable: true,
    stale: false,
    projects: [],
    ungroupedSessions: [],
    ...overrides,
  }
}

function makeFixture(deviceOverrides: Partial<RemoteDeviceSnapshot> = {}) {
  const device = makeDevice(deviceOverrides)
  const mirrorTargets = [{ localId: 'local-m1', alias: 'pve', remoteId: 'remote-1' }]
  const syncCalls: Array<{ alias?: string; force?: boolean }> = []
  const panels: Array<{ tab?: string; alias?: string }> = []
  const api = {
    listRemoteProjects: async () => ({
      devices: [device],
      config: { version: 1 as const, devices: [] },
      mirrors: mirrorTargets.map(target => target.localId),
      mirrorTargets,
    }),
    syncRemoteProjects: async (options?: { alias?: string; force?: boolean; signal?: AbortSignal }) => {
      if (options === undefined) syncCalls.push({})
      else {
        const { signal: _signal, ...recorded } = options
        syncCalls.push(recorded)
      }
      return { devices: [device], mirrorTargets }
    },
    patchRemoteDeviceConfig: async () => { throw new Error('not used') },
    addRemotePinnedProject: async () => { throw new Error('not used') },
    removeRemotePinnedProject: async () => { throw new Error('not used') },
    readRemoteSession: async () => { throw new Error('not used') },
    openRemoteProjectsStream: (): RemoteProjectsStreamConnection => ({
      isOpen: () => false,
      send: () => false,
      close: () => {},
    }) as unknown as RemoteProjectsStreamConnection,
  } as unknown as RemoteProjectsApi
  const controller = new RemoteProjectsController(api, {
    selectPanel: () => undefined,
    openSshPanel: (tab, alias) => { panels.push({ tab, alias }) },
  })
  controllers.push(controller)
  return { controller, syncCalls, panels }
}

async function renderChip(controller: RemoteProjectsController, sessionId: string): Promise<HTMLDivElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  roots.push(root)
  await act(async () => { root.render(<RemoteSessionDeviceChip controller={controller} sessionId={sessionId} />) })
  return host
}

function menuItem(label: string): HTMLElement {
  const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent?.includes(label))
  if (item === undefined) throw new Error(`menu item ${label} not found`)
  return item
}

describe('remote session header device chip', () => {
  it('operator viewing a local session sees no device chip in the conversation header', async () => {
    // Given a controller that knows one mirrored remote session
    const { controller } = makeFixture()
    await act(async () => { await controller.ensureLoaded() })

    // When the header renders for a session that is not mirrored
    const host = await renderChip(controller, 'local-plain')

    // Then the slot stays empty
    expect(host.childElementCount).toBe(0)
  })

  it('operator viewing a mirrored remote session sees its device and reaches terminal, refresh, and device management from the chip', async () => {
    // Given a mirrored remote session owned by the pve device
    const { controller, syncCalls, panels } = makeFixture()
    await act(async () => { await controller.ensureLoaded() })

    // When the header renders for the mirrored session
    const host = await renderChip(controller, 'local-m1')
    const chip = host.querySelector<HTMLButtonElement>('[data-ssh-session-device-chip]')!

    // Then the chip names the device with its address and status
    expect(chip.getAttribute('data-ssh-session-device-chip')).toBe('pve')
    expect(chip.textContent).toBe('pve')
    expect(chip.getAttribute('aria-label')).toBe('远程会话所在设备 · pve · root@192.168.50.5 · 在线')
    expect(chip.getAttribute('aria-expanded')).toBe('false')

    // When the operator opens the chip menu and picks the terminal
    await act(async () => { chip.click() })
    expect(chip.getAttribute('aria-expanded')).toBe('true')
    expect(document.body.textContent).toContain('pve · root@192.168.50.5 · linux · 在线')
    await act(async () => { menuItem('打开终端').click() })
    // Then the SSH panel opens on that device's terminal and the menu closes
    expect(panels).toEqual([{ tab: 'terminal', alias: 'pve' }])
    expect(chip.getAttribute('aria-expanded')).toBe('false')

    // When the operator refreshes the device and then opens device management
    await act(async () => { chip.click() })
    await act(async () => { menuItem('刷新此设备').click() })
    await act(async () => { chip.click() })
    await act(async () => { menuItem('管理 SSH 设备').click() })
    // Then only that device is force-synced and the device manager opens
    expect(syncCalls.at(-1)).toEqual({ alias: 'pve', force: true })
    expect(panels).toEqual([{ tab: 'terminal', alias: 'pve' }, { tab: 'projects', alias: undefined }])
  })

  it('operator viewing a mirrored session on a device still syncing sees syncing in the chip status and menu', async () => {
    // Given a device snapshot reported as syncing by the backend while this client has no local sync in flight
    const { controller } = makeFixture({ status: 'syncing' })
    await act(async () => { await controller.ensureLoaded() })

    // When the header renders for its mirrored session
    const host = await renderChip(controller, 'local-m1')
    const chip = host.querySelector<HTMLButtonElement>('[data-ssh-session-device-chip]')!

    // Then both the accessible status and the menu details report syncing, not idle
    expect(chip.getAttribute('aria-label')).toBe('远程会话所在设备 · pve · root@192.168.50.5 · 同步中…')
    await act(async () => { chip.click() })
    expect(document.body.textContent).toContain('pve · root@192.168.50.5 · linux · 同步中…')
  })
})
