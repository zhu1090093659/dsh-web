// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots/client'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  RemoteDeviceConfig,
  RemoteDeviceConfigPatch,
  RemoteDeviceSnapshot,
  RemoteProjectsClientFrame,
  RemoteProjectsConfig,
  RemoteProjectsServerFrame,
  RemoteSessionPage,
} from '../src/protocol.ts'
import type { RemoteProjectsStreamConnection, SshApi } from '../src/client/api.ts'
import {
  RemoteProjectsController,
  SSH_REMOTE_SESSION_PANEL_ID,
  type RemoteProjectsApi,
} from '../src/client/remote-projects/controller.ts'
import { HeroDeviceOption, SidebarDeviceAction } from '../src/client/remote-projects/DeviceSelector.tsx'
import { RemoteSessionView } from '../src/client/remote-projects/RemoteSessionView.tsx'
import {
  HERO_DEVICE_SLOT_ID,
  registerRemoteProjectsSurfaces,
  SIDEBAR_DEVICE_SLOT_ID,
} from '../src/client/remote-projects/register.tsx'
import {
  mountSidebarRemoteProjects,
  SIDEBAR_REMOTE_PROJECTS_HOST_ATTR,
} from '../src/client/remote-projects/sidebar-mount.tsx'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
const controllers: RemoteProjectsController[] = []

afterEach(() => {
  for (const ctrl of controllers.splice(0)) ctrl.dispose()
  for (const root of roots.splice(0)) {
    act(() => { root.unmount() })
  }
  document.body.replaceChildren()
  globalThis.localStorage?.clear()
})

class FakeStream implements RemoteProjectsStreamConnection {
  onOpen: (() => void) | undefined
  onFrame: ((frame: RemoteProjectsServerFrame) => void) | undefined
  onClose: ((reason?: string) => void) | undefined
  sent: RemoteProjectsClientFrame[] = []
  open = true
  closed = false

  emitOpen(): void {
    this.open = true
    this.onOpen?.()
  }

  emitFrame(frame: RemoteProjectsServerFrame): void {
    this.onFrame?.(frame)
  }

  send(frame: RemoteProjectsClientFrame): boolean {
    if (!this.open || this.closed) return false
    this.sent.push(frame)
    return true
  }

  isOpen(): boolean {
    return this.open && !this.closed
  }

  close(): void {
    this.closed = true
    this.open = false
  }
}

class FakeRemoteProjectsApi implements RemoteProjectsApi {
  devices: RemoteDeviceSnapshot[]
  config: RemoteProjectsConfig
  stream = new FakeStream()
  earlierPage: RemoteSessionPage

  constructor() {
    this.config = {
      version: 1,
      devices: [{ alias: 'macbook', enabled: true, pinnedProjects: [] }],
    }
    this.devices = [
      {
        alias: 'macbook',
        host: '192.168.31.20',
        user: 'zcl',
        port: 22,
        enabled: true,
        status: 'online',
        dshAvailable: true,
        stale: false,
        latencyMs: 32,
        projects: [
          {
            id: 'ws-mac-1',
            alias: 'macbook',
            path: '/Users/zcl/code/app',
            title: 'mac-app',
            manual: false,
            sessions: [
              {
                id: 'sess-mac-1',
                workspaceId: 'ws-mac-1',
                cwd: '/Users/zcl/code/app',
                title: 'Optimize build speed',
                createdAt: 1797000000000,
                updatedAt: Date.now() - 120_000,
                pinned: false,
                archived: false,
                blank: false,
                running: false,
                turns: 2,
                steps: 3,
              },
            ],
          },
        ],
        ungroupedSessions: [],
      },
      {
        alias: 'gpu-box',
        host: '10.0.0.5',
        user: 'zcl',
        port: 22,
        enabled: false,
        status: 'idle',
        dshAvailable: true,
        stale: true,
        projects: [],
        ungroupedSessions: [],
      },
    ]
    this.earlierPage = {
      alias: 'macbook',
      sessionId: 'sess-mac-1',
      cwd: '/Users/zcl/code/app',
      title: 'Optimize build speed',
      fileVersion: '100:200',
      unchanged: false,
      items: [{ seq: 1, time: 1797000001000, kind: 'user', text: 'Earlier prompt' }],
      earliestSeq: 1,
      latestSeq: 1,
      hasMoreBefore: false,
      totalItems: 3,
      running: false,
      transport: { mode: 'cache', compressed: false, wireBytes: 0, durationMs: 0 },
    }
  }

  async listRemoteProjects(): Promise<{ devices: RemoteDeviceSnapshot[]; config: RemoteProjectsConfig }> {
    return { devices: this.devices, config: this.config }
  }

  async syncRemoteProjects(): Promise<{ devices: RemoteDeviceSnapshot[] }> {
    return { devices: this.devices }
  }

  async patchRemoteDeviceConfig(patch: RemoteDeviceConfigPatch): Promise<{
    device: RemoteDeviceConfig
    devices: RemoteDeviceSnapshot[]
    config: RemoteProjectsConfig
  }> {
    this.devices = this.devices.map(d => d.alias === patch.alias ? { ...d, enabled: Boolean(patch.enabled ?? d.enabled) } : d)
    const device: RemoteDeviceConfig = { alias: patch.alias, enabled: Boolean(patch.enabled), pinnedProjects: [] }
    return { device, devices: this.devices, config: this.config }
  }

  async addRemotePinnedProject(alias: string, path: string, title?: string) {
    const device: RemoteDeviceConfig = { alias, enabled: true, pinnedProjects: [{ path, title }] }
    return { device, devices: this.devices, config: this.config }
  }

  async removeRemotePinnedProject(alias: string) {
    const device: RemoteDeviceConfig = { alias, enabled: true, pinnedProjects: [] }
    return { device, devices: this.devices, config: this.config }
  }

  async readRemoteSession(): Promise<RemoteSessionPage> {
    return this.earlierPage
  }

  openRemoteProjectsStream(): RemoteProjectsStreamConnection {
    return this.stream
  }
}

describe('remote projects UI slots, device dropdown, sidebar tree, and session view', () => {
  it('operator mounting the plugin registers sidebar device selector, hero option, and central remote session view in the real SlotCore', () => {
    // Given a real SlotCore declaring sidebar.session.action, conversation.hero.options, and main
    const core = new SlotCore()
    core.register(
      {
        name: 'root',
        children: {
          'sidebar.session.action': { kind: 'hoc', scope: 'root' },
          'conversation.hero.options': { kind: 'list', scope: 'session' },
          main: { kind: 'keyed', scope: 'root' },
        },
      } as never,
      (() => null) as never,
    )
    const ctx = {
      slots: {
        inject: (_key: string, cb: () => () => void) => cb(),
        register: (opts: Record<string, unknown>, comp: unknown) => core.register(opts as never, comp as never),
      },
    } as unknown as ClientContext
    const api = new FakeRemoteProjectsApi()
    const ctrl = new RemoteProjectsController(api, { selectPanel: () => undefined, openSshPanel: () => undefined })
    controllers.push(ctrl)

    // When registering remote project surfaces and later disposing them
    const dispose = registerRemoteProjectsSurfaces(ctx, ctrl, api as unknown as SshApi)
    const hocEntries = core.entries('sidebar.session.action')
    const heroEntries = core.entries('conversation.hero.options')
    const mainEntries = core.entries('main')

    // Then all three official slots hold the expected entries and clear completely on dispose
    expect(hocEntries).toHaveLength(1)
    expect(hocEntries[0]!.options.id).toBe(SIDEBAR_DEVICE_SLOT_ID)
    expect(heroEntries).toHaveLength(1)
    expect(heroEntries[0]!.options.id).toBe(HERO_DEVICE_SLOT_ID)
    expect(mainEntries.some(e => e.options.key === SSH_REMOTE_SESSION_PANEL_ID)).toBe(true)

    dispose()
    expect(core.entries('sidebar.session.action')).toHaveLength(0)
    expect(core.entries('conversation.hero.options')).toHaveLength(0)
    expect(core.entries('main')).toHaveLength(0)
  })

  it('operator opening the sidebar device dropdown switches scope, pins a remote device, and hides cleanly in collapsed rail mode', async () => {
    // Given a SidebarDeviceAction mounted in wide mode with two configured SSH devices
    const api = new FakeRemoteProjectsApi()
    const ctrl = new RemoteProjectsController(api, { selectPanel: () => undefined, openSshPanel: () => undefined })
    controllers.push(ctrl)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)

    await act(async () => {
      root.render(
        <SidebarDeviceAction wide={true} controller={ctrl}>
          <button type="button" data-new-session="">New Session</button>
        </SidebarDeviceAction>,
      )
    })

    // When clicking the device selector trigger, pinning gpu-box, and selecting macbook
    const trigger = container.querySelector<HTMLButtonElement>('[data-ssh-device-selector]')!
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    await act(async () => { trigger.click() })

    const menu = document.body.querySelector('[data-ssh-device-menu]')!
    expect(menu.getAttribute('role')).toBe('menu')
    const pinButtons = menu.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')
    expect(pinButtons.length).toBe(2)
    await act(async () => { pinButtons[1]!.click() })

    const macItem = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
      .find(b => b.textContent?.includes('macbook'))!
    await act(async () => { macItem.click() })

    // Then the controller reflects macbook as selected device and gpu-box as enabled, and rail mode passes only children through
    expect(ctrl.getSnapshot().selectedDevice).toBe('macbook')
    expect(ctrl.getSnapshot().devices.find(d => d.alias === 'gpu-box')?.enabled).toBe(true)

    await act(async () => {
      root.render(
        <SidebarDeviceAction wide={false} controller={ctrl}>
          <button type="button" data-new-session="">New Session</button>
        </SidebarDeviceAction>,
      )
    })
    expect(container.querySelector('[data-ssh-device-selector]')).toBeNull()
    expect(container.querySelector('[data-new-session]')?.textContent).toBe('New Session')
  })

  it('operator clicking a remote session in the sidebar tree opens the central remote session view, loads earlier history, and streams a prompt', async () => {
    // Given a sidebar scrollport host and central RemoteSessionView backed by the shared controller
    const api = new FakeRemoteProjectsApi()
    const selectedPanels: Array<string | null> = []
    const ctrl = new RemoteProjectsController(api, {
      selectPanel: (id) => { selectedPanels.push(id) },
      openSshPanel: () => undefined,
    })
    controllers.push(ctrl)

    const scrollport = document.createElement('div')
    scrollport.setAttribute('data-sidebar-scrollport', '')
    document.body.appendChild(scrollport)
    let unmountSidebar!: () => void
    await act(async () => { unmountSidebar = mountSidebarRemoteProjects(ctrl, api as unknown as SshApi) })

    const viewHost = document.createElement('div')
    document.body.appendChild(viewHost)
    const viewRoot = createRoot(viewHost)
    roots.push(viewRoot)
    await act(async () => {
      viewRoot.render(<RemoteSessionView controller={ctrl} />)
    })

    // When clicking the discovered remote session row and receiving the WS snapshot + loading earlier messages + sending a follow-up prompt
    await act(async () => { await ctrl.ensureLoaded() })
    const hostEl = scrollport.querySelector(`[${SIDEBAR_REMOTE_PROJECTS_HOST_ATTR}]`)
    expect(hostEl?.getAttribute('data-dsh-plugin')).toBe('ssh')
    const sessionBtn = scrollport.querySelector<HTMLButtonElement>('[data-ssh-remote-session="macbook:sess-mac-1"]')!
    expect(sessionBtn.textContent).toContain('Optimize build speed')

    await act(async () => { sessionBtn.click() })
    await act(async () => {
      api.stream.emitOpen()
      api.stream.emitFrame({
        type: 'snapshot',
        page: {
          alias: 'macbook',
          sessionId: 'sess-mac-1',
          cwd: '/Users/zcl/code/app',
          title: 'Optimize build speed',
          fileVersion: '100:200',
          unchanged: false,
          items: [
            { seq: 2, time: 1797000002000, kind: 'user', text: 'Latest question' },
            { seq: 3, time: 1797000003000, kind: 'assistant', text: 'Latest answer' },
          ],
          earliestSeq: 2,
          latestSeq: 3,
          hasMoreBefore: true,
          totalItems: 3,
          running: false,
          transport: { mode: 'remote-projected', compressed: true, wireBytes: 340, durationMs: 28 },
        },
      })
    })

    const loadMoreBtn = [...viewHost.querySelectorAll<HTMLButtonElement>('button')]
      .find(b => b.textContent?.includes('更早') || b.textContent?.includes('earlier'))!
    expect(loadMoreBtn.tagName).toBe('BUTTON')
    await act(async () => { loadMoreBtn.click() })

    await act(async () => { ctrl.sendPrompt('Run tests on mac') })
    await act(async () => {
      api.stream.emitFrame({
        type: 'turn_started',
        requestId: 'req-1',
        runId: 'run-77',
        alias: 'macbook',
        cwd: '/Users/zcl/code/app',
        sessionId: 'sess-mac-1',
      })
      api.stream.emitFrame({
        type: 'turn_event',
        runId: 'run-77',
        alias: 'macbook',
        sessionId: 'sess-mac-1',
        event: { kind: 'delta', text: 'Tests passing!' },
      })
    })

    // Then the central panel opened, earlier messages prepended in order, and streaming output rendered live
    expect(selectedPanels).toContain(SSH_REMOTE_SESSION_PANEL_ID)
    expect(ctrl.getSnapshot().activeSession?.items.map(i => i.seq)).toEqual([1, 2, 3])
    expect(viewHost.textContent).toContain('Earlier prompt')
    expect(viewHost.textContent).toContain('Latest answer')
    expect(viewHost.textContent).toContain('Tests passing!')

    await act(async () => { unmountSidebar() })
    expect(scrollport.querySelector(`[${SIDEBAR_REMOTE_PROJECTS_HOST_ATTR}]`)).toBeNull()
  })

  it('operator picking a remote project from the New Session hero dropdown starts a draft remote session', async () => {
    // Given a HeroDeviceOption rendered beside the local workspace selector
    const api = new FakeRemoteProjectsApi()
    const selectedPanels: Array<string | null> = []
    const ctrl = new RemoteProjectsController(api, {
      selectPanel: (id) => { selectedPanels.push(id) },
      openSshPanel: () => undefined,
    })
    controllers.push(ctrl)

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)

    await act(async () => { root.render(<HeroDeviceOption controller={ctrl} />) })

    // When opening the hero dropdown, expanding macbook, and picking mac-app
    const trigger = container.querySelector<HTMLButtonElement>('[data-ssh-hero-device]')!
    await act(async () => { trigger.click() })
    const menu = document.body.querySelector('[data-ssh-hero-device-menu]')!
    const macBtn = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')]
      .find(b => b.textContent?.includes('macbook'))!
    await act(async () => { macBtn.click() })
    const projBtn = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')]
      .find(b => b.textContent?.includes('mac-app'))!
    await act(async () => { projBtn.click() })

    // Then a fresh draft session targeting macbook and /Users/zcl/code/app is opened in the central view
    expect(selectedPanels).toContain(SSH_REMOTE_SESSION_PANEL_ID)
    expect(ctrl.getSnapshot().activeSession?.alias).toBe('macbook')
    expect(ctrl.getSnapshot().activeSession?.projectPath).toBe('/Users/zcl/code/app')
    expect(ctrl.getSnapshot().activeSession?.sessionId).toBeNull()
  })
})
