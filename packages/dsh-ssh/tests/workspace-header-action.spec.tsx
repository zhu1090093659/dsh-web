// @vitest-environment jsdom
import { createElement, type ComponentType, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import type { SshApi } from '../src/client/api.ts'
import { SidebarDeviceAction } from '../src/client/remote-projects/DeviceSelector.tsx'
import { RemoteProjectsController } from '../src/client/remote-projects/controller.ts'
import {
  registerRemoteProjectsSurfaces,
  SIDEBAR_DEVICE_SLOT_ID,
  WORKSPACE_HEADER_ADD_SLOT_ID,
} from '../src/client/remote-projects/register.tsx'
import { tt } from '../src/client/panel/helpers.ts'
import type { RemoteDeviceSnapshot } from '../src/protocol.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: Array<() => void | Promise<void>> = []

function track(fn: () => void | Promise<void>): void {
  cleanups.push(fn)
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  document.body.replaceChildren()
})

function device(alias: string): RemoteDeviceSnapshot {
  return {
    alias,
    host: `${alias}.example`,
    user: 'dev',
    port: 22,
    enabled: true,
    status: 'online',
    dshAvailable: true,
    projects: [],
  } as unknown as RemoteDeviceSnapshot
}

function makeApi(devices: readonly RemoteDeviceSnapshot[]): SshApi {
  const fakeStream = {
    onOpen: undefined,
    onFrame: undefined,
    onClose: undefined,
    send: () => true,
    isOpen: () => true,
    close: () => {},
  }
  return {
    listRemoteProjects: async () => ({
      devices: [...devices],
      config: undefined,
      mirrors: [],
      mirrorTargets: [],
      mirrorParents: {},
      mirrorModes: {},
    }),
    syncRemoteProjects: async () => ({ devices: [...devices] }),
    ls: async () => [],
    sessionMeta: async () => ({ device: 'local', branches: {} }),
    readRemoteProjectGit: async () => ({ repo: false, files: [] }),
    openRemoteProjectsStream: () => fakeStream,
  } as unknown as SshApi
}

interface SlotsHarness {
  ctx: ClientContext
  core: SlotCore
  declareWorkspaceHeaderSlot: () => () => void
}

function makeSlotsHarness(options: { failHeaderRegister?: boolean } = {}): SlotsHarness {
  const core = new SlotCore()
  core.register(
    {
      name: 'root',
      children: {
        'sidebar.session.action': { kind: 'hoc', scope: 'root' },
        'conversation.hero.options': { kind: 'list', scope: 'session' },
        'conversation.hero.workspace': { kind: 'single', scope: 'root' },
        'conversation.hero.agentPreset': { kind: 'single', scope: 'root' },
        'conversation.input.model': { kind: 'single', scope: 'root' },
        'conversation.input.permission': { kind: 'single', scope: 'root' },
        'conversation.session.header.actions': { kind: 'list', scope: 'session' },
        'sidebar.workspaces': { kind: 'single', scope: 'root' },
        main: { kind: 'keyed', scope: 'root' },
      },
    } as never,
    (() => null) as never,
  )

  const ctx = {
    get: () => undefined,
    sessions: {
      list: {
        getSnapshot: () => ({ ids: [], byId: {} }),
        subscribe: () => () => {},
      },
    },
    slots: {
      inject(key: string, cb: () => (() => void) | void): () => void {
        let active: (() => void) | undefined
        let epoch: number | undefined
        let stopped = false
        const reconcile = (): void => {
          if (stopped) return
          const spec = core.specDynamic(key)
          const nextEpoch = core.declarationEpoch(key)
          if (active !== undefined && epoch === nextEpoch) return
          active?.()
          active = undefined
          epoch = undefined
          if (spec === undefined) return
          const result = cb()
          active = typeof result === 'function' ? result : () => {}
          epoch = nextEpoch
        }
        const unsubscribe = core.subscribeDeclaration(key, reconcile)
        reconcile()
        return () => {
          stopped = true
          unsubscribe()
          active?.()
          active = undefined
        }
      },
      register(regOptions: Record<string, unknown>, component: unknown): () => void {
        if (options.failHeaderRegister && regOptions.name === 'sidebar.workspaces.header.action') {
          throw new Error('header action registration refused')
        }
        return core.register(regOptions as never, component as never)
      },
    },
  } as unknown as ClientContext

  return {
    ctx,
    core,
    declareWorkspaceHeaderSlot: () => core.register(
      {
        name: 'sidebar.workspaces',
        children: { 'sidebar.workspaces.header.action': { kind: 'list', scope: 'root' } },
      } as never,
      (() => null) as never,
    ),
  }
}

async function mountComponent(renderNode: () => React.ReactNode): Promise<{ host: HTMLDivElement; rerender: () => Promise<void> }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root: Root = createRoot(host)
  await act(async () => { root.render(renderNode()) })
  track(() => { root.unmount() })
  return {
    host,
    rerender: async () => { await act(async () => { root.render(renderNode()) }) },
  }
}

function menuAddButton(label: string): HTMLButtonElement | undefined {
  const menu = document.body.querySelector('[role="menu"]')
  if (menu === null) return undefined
  return [...menu.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes(label))
}

async function setupSurfaces(options: { failHeaderRegister?: boolean } = {}) {
  const devices = [device('macbook'), device('gpu-box')]
  const api = makeApi(devices)
  const slots = makeSlotsHarness(options)
  const ctrl = new RemoteProjectsController(api, {
    selectPanel: () => undefined,
    openSshPanel: () => undefined,
  })
  track(() => { ctrl.dispose() })
  await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
  let dispose!: () => void
  await act(async () => { dispose = registerRemoteProjectsSurfaces(slots.ctx, ctrl, api) })
  track(() => { dispose() })
  return { ctrl, api, slots, dispose }
}

describe('SSH sidebar.workspaces.header.action slot adoption', () => {
  it('user on a host without sidebar.workspaces.header.action keeps Add remote project in the legacy device menu', async () => {
    // Given a host whose slots declare legacy sidebar.session.action but never the header action slot
    const { ctrl, slots } = await setupSurfaces()

    // When surfaces are mounted and the legacy device menu is opened
    expect(slots.core.entries('sidebar.workspaces.header.action')).toEqual([])
    expect(ctrl.getSnapshot().workspaceHeaderAddActive).toBe(false)
    expect(slots.core.entries('sidebar.session.action').map(entry => entry.options.id)).toEqual([SIDEBAR_DEVICE_SLOT_ID])

    await mountComponent(() => createElement(SidebarDeviceAction, { wide: true, controller: ctrl }, createElement('button', { type: 'button' }, 'New')))
    const trigger = document.body.querySelector<HTMLButtonElement>('[data-ssh-device-selector]')
    expect(trigger !== null).toBe(true)
    await act(async () => { trigger?.click() })

    // Then the legacy footer still offers Add remote project and it opens the Add project dialog state
    const addButton = menuAddButton(tt('projects.action.addProject'))
    expect(addButton !== undefined).toBe(true)
    await act(async () => { addButton?.click() })
    expect(ctrl.getSnapshot().addProjectDialogOpen).toBe(true)
  })

  it('user on a host with sidebar.workspaces.header.action gets one header button for Add remote project while non-matching device controls stay in the device menu', async () => {
    // Given surfaces mounted first without the slot, then the new header slot is declared by ui-workspace
    const { ctrl, slots } = await setupSurfaces()
    const disposeSlotDeclaration = slots.declareWorkspaceHeaderSlot()
    track(disposeSlotDeclaration)

    // When both the legacy device menu and the new header occupant are rendered
    const entries = slots.core.entries('sidebar.workspaces.header.action')
    expect(entries).toHaveLength(1)
    expect(entries[0]?.options.id).toBe(WORKSPACE_HEADER_ADD_SLOT_ID)
    expect(ctrl.getSnapshot().workspaceHeaderAddActive).toBe(true)

    await mountComponent(() => createElement(SidebarDeviceAction, { wide: true, controller: ctrl }, createElement('button', { type: 'button' }, 'New')))
    const trigger = document.body.querySelector<HTMLButtonElement>('[data-ssh-device-selector]')
    await act(async () => { trigger?.click() })

    // Then Add moved out of the legacy footer while sync, manage, and device scope radios stay
    expect(menuAddButton(tt('projects.action.addProject'))).toBeUndefined()
    const menu = document.body.querySelector('[role="menu"]')
    const menuTexts = menu === null ? [] : [...menu.querySelectorAll('button')].map(button => button.textContent ?? '')
    expect(menuTexts.some(text => text.includes(tt('projects.action.syncAll')))).toBe(true)
    expect(menuTexts.some(text => text.includes(tt('projects.action.manageDevices')))).toBe(true)
    expect(menu?.querySelectorAll('button[role="menuitemradio"]').length).toBeGreaterThan(0)

    // And closing menu + rendering the header entry renders exactly one icon button that opens the portal dialog
    await act(async () => { trigger?.click() })
    const entry = entries[0]
    const Injected = entry?.component as ComponentType<Record<string, unknown>>
    const injectedProps = (entry?.inject?.() as Record<string, unknown> | undefined) ?? {}
    const addWorkspacePaths: string[] = []
    const headerView = await mountComponent(() => createElement(Injected, {
      ...injectedProps,
      busy: false,
      addWorkspace: async (path: string) => { addWorkspacePaths.push(path); return true },
    }))
    const buttons = headerView.host.querySelectorAll('button')
    expect(buttons).toHaveLength(1)
    const button = buttons[0] as HTMLButtonElement
    expect(button.getAttribute('data-ssh-workspace-header-add')).toBe('')
    expect(button.getAttribute('aria-label')).toBe(tt('projects.action.addProject'))
    expect(button.disabled).toBe(false)
    await act(async () => { button.click() })

    // Then Add remote project dialog opened through the body portal host and no local addWorkspace path was requested
    expect(ctrl.getSnapshot().addProjectDialogOpen).toBe(true)
    expect(addWorkspacePaths).toEqual([])
    expect(document.body.querySelector('[data-ssh-add-project-dialog]') !== null).toBe(true)
  })

  it('operator withdrawing the workspace header slot restores legacy Add and busy disables the header button', async () => {
    // Given a host where the header slot is declared and active
    const { ctrl, slots } = await setupSurfaces()
    const disposeSlotDeclaration = slots.declareWorkspaceHeaderSlot()
    const entries = slots.core.entries('sidebar.workspaces.header.action')
    const entry = entries[0]
    const Injected = entry?.component as ComponentType<Record<string, unknown>>
    const injectedProps = (entry?.inject?.() as Record<string, unknown> | undefined) ?? {}
    const headerView = await mountComponent(() => createElement(Injected, { ...injectedProps, busy: true }))

    // When the header renders while busy
    const busyButton = headerView.host.querySelector('button') as HTMLButtonElement
    expect(busyButton.disabled).toBe(true)
    await act(async () => { busyButton.click() })

    // Then a busy header action does not open the dialog
    expect(ctrl.getSnapshot().addProjectDialogOpen).toBe(false)

    // When the host withdraws the header slot declaration (HMR or plugin unload)
    disposeSlotDeclaration()

    // Then our entry and active flag are cleaned up and legacy device menu regains Add
    expect(slots.core.entries('sidebar.workspaces.header.action')).toEqual([])
    expect(ctrl.getSnapshot().workspaceHeaderAddActive).toBe(false)
    await mountComponent(() => createElement(SidebarDeviceAction, { wide: true, controller: ctrl }, createElement('button', { type: 'button' }, 'New')))
    const trigger = document.body.querySelector<HTMLButtonElement>('[data-ssh-device-selector]')
    await act(async () => { trigger?.click() })
    expect(menuAddButton(tt('projects.action.addProject')) !== undefined).toBe(true)
  })

  it('operator handles a slots.register refusal for the new slot without throwing or dropping legacy Add', async () => {
    // Given a slots.register that throws for sidebar.workspaces.header.action
    const { ctrl, slots } = await setupSurfaces({ failHeaderRegister: true })

    // When the header slot gets declared anyway
    const disposeSlotDeclaration = slots.declareWorkspaceHeaderSlot()
    track(disposeSlotDeclaration)

    // Then the failure is caught locally, active flag stays false, and legacy menu keeps Add
    expect(ctrl.getSnapshot().workspaceHeaderAddActive).toBe(false)
    expect(slots.core.entries('sidebar.workspaces.header.action')).toEqual([])
    await mountComponent(() => createElement(SidebarDeviceAction, { wide: true, controller: ctrl }, createElement('button', { type: 'button' }, 'New')))
    const trigger = document.body.querySelector<HTMLButtonElement>('[data-ssh-device-selector]')
    await act(async () => { trigger?.click() })
    expect(menuAddButton(tt('projects.action.addProject')) !== undefined).toBe(true)
  })
})
