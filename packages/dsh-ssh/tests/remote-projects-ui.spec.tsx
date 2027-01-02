// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  RemoteDeviceConfig,
  RemoteDeviceConfigPatch,
  RemoteDeviceSnapshot,
  RemoteProjectFileContent,
  RemoteProjectGitState,
  RemoteProjectSkill,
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
import type { RemoteProjectsControllerOptions } from '../src/client/remote-projects/controller.ts'
import type { RemoteProjectsTogglePreference } from '../src/client/remote-projects/preferences.ts'
import { ProjectsTab } from '../src/client/panel/ProjectsTab.tsx'
import {
  computeSidebarMenuFrame,
  HeroDeviceOption,
  SidebarDeviceAction,
} from '../src/client/remote-projects/DeviceSelector.tsx'
import { HeroRemoteWorkspacePicker } from '../src/client/remote-projects/HeroRemoteWorkspacePicker.tsx'
import { mountHeroRemoteSubmit } from '../src/client/remote-projects/hero-submit.ts'
import { RemoteSessionView } from '../src/client/remote-projects/RemoteSessionView.tsx'
import {
  HeroRemoteAgentPresetControl,
  HeroRemoteBranchChip,
  HeroRemoteModelControl,
  HeroRemotePermissionControl,
} from '../src/client/remote-projects/HeroRemoteControls.tsx'
import {
  HERO_BRANCH_SLOT_ID,
  HERO_DEVICE_SLOT_ID,
  HeroRemoteFrameScope,
  MAIN_HERO_CONTENT_SELECTOR,
  registerRemoteProjectsSurfaces,
  SESSION_HEADER_DEVICE_SLOT_ID,
  SIDEBAR_DEVICE_SLOT_ID,
} from '../src/client/remote-projects/register.tsx'
import {
  mountSidebarRemoteProjects,
  SIDEBAR_REMOTE_PROJECTS_HOST_ATTR,
} from '../src/client/remote-projects/sidebar-mount.tsx'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
const controllers: RemoteProjectsController[] = []

class TogglePreference implements RemoteProjectsTogglePreference {
  private readonly listeners = new Set<() => void>()

  constructor(private value: boolean) {}

  get = (): boolean => this.value

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  set(next: boolean): void {
    if (this.value === next) return
    this.value = next
    for (const listener of [...this.listeners]) listener()
  }
}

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
  syncCalls: Array<{ alias?: string; aliases?: string[]; force?: boolean }> = []
  lastSyncSignal: AbortSignal | undefined
  private readonly hiddenProjects = new Map<string, RemoteDeviceSnapshot['projects']>()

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
        models: [
          { provider: 'remote-provider', providerName: 'Remote Provider', id: 'remote-flash', name: 'Remote Flash', reasoningEfforts: ['low', 'high'] },
          { provider: 'remote-provider', providerName: 'Remote Provider', id: 'remote-pro', name: 'Remote Pro' },
        ],
        defaultModel: { provider: 'remote-provider', model: 'remote-flash', reasoningEffort: 'high' },
        agentPresets: [
          { id: 'remote-preset', name: 'Remote Preset', description: 'Preset on the remote host', isDefault: true },
          { id: 'second-preset', name: 'Second Preset' },
        ],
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

  async syncRemoteProjects(options?: { alias?: string; aliases?: string[]; force?: boolean; signal?: AbortSignal }): Promise<{ devices: RemoteDeviceSnapshot[] }> {
    this.lastSyncSignal = options?.signal
    this.syncCalls.push({
      ...(options?.alias !== undefined ? { alias: options.alias } : {}),
      ...(options?.aliases !== undefined ? { aliases: options.aliases } : {}),
      ...(options?.force !== undefined ? { force: options.force } : {}),
    })
    return { devices: this.devices }
  }

  async patchRemoteDeviceConfig(patch: RemoteDeviceConfigPatch): Promise<{
    device: RemoteDeviceConfig
    devices: RemoteDeviceSnapshot[]
    config: RemoteProjectsConfig
  }> {
    const previous = this.config.devices.find(d => d.alias === patch.alias)
    const device: RemoteDeviceConfig = {
      alias: patch.alias,
      enabled: patch.enabled ?? previous?.enabled ?? false,
      ...(patch.dshHome !== undefined ? (patch.dshHome === null ? {} : { dshHome: patch.dshHome }) : (previous?.dshHome !== undefined ? { dshHome: previous.dshHome } : {})),
      ...(patch.dshBin !== undefined ? (patch.dshBin === null ? {} : { dshBin: patch.dshBin }) : (previous?.dshBin !== undefined ? { dshBin: previous.dshBin } : {})),
      pinnedProjects: patch.pinnedProjects ?? previous?.pinnedProjects ?? [],
      ignoredProjects: patch.ignoredProjects ?? previous?.ignoredProjects ?? [],
    }
    this.config = {
      version: 1,
      devices: [...this.config.devices.filter(candidate => candidate.alias !== patch.alias), device],
    }
    this.devices = this.devices.map(d => {
      if (d.alias !== patch.alias) return d
      const allProjects = [...d.projects, ...(this.hiddenProjects.get(d.alias) ?? [])]
      const ignored = new Set((device.ignoredProjects ?? []).map(project => project.path))
      this.hiddenProjects.set(d.alias, allProjects.filter(project => ignored.has(project.path)))
      return { ...d, enabled: device.enabled, projects: allProjects.filter(project => !ignored.has(project.path)) }
    })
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

  async readRemoteSession(_params?: { alias: string; sessionId: string; limit?: number; beforeSeq?: number; afterSeq?: number; fileVersion?: string }): Promise<RemoteSessionPage> {
    return this.earlierPage
  }

  projectFiles: Array<{ path: string; kind: 'file' | 'dir' }> = [
    { path: 'src/app.ts', kind: 'file' },
    { path: 'docs', kind: 'dir' },
  ]

  async listRemoteProjectFiles(params: { alias: string; cwd: string; query?: string; limit?: number }) {
    const q = (params.query ?? '').toLowerCase()
    return this.projectFiles.filter(f => q === '' || f.path.toLowerCase().includes(q))
  }

  projectSkills: RemoteProjectSkill[] = [
    { name: 'deploy', description: 'Deploy to production', userInvocable: true, modelInvocable: true },
    { name: 'hidden-skill', description: 'Hidden from user menu', userInvocable: false, modelInvocable: true },
  ]
  skillsFail = false

  async listRemoteProjectSkills(): Promise<RemoteProjectSkill[]> {
    if (this.skillsFail) throw new Error('skills probe failed')
    return this.projectSkills
  }

  directoryEntries: Array<{ name: string; type: 'dir' | 'file'; size: number; mtimeMs: number }> = [
    { name: 'src', type: 'dir', size: 0, mtimeMs: 1700000000000 },
    { name: 'README.md', type: 'file', size: 12, mtimeMs: 1700000000000 },
  ]
  fileContents = new Map<string, string>([['/Users/zcl/code/app/src/app.ts', 'export const ok = true\n']])
  gitState: RemoteProjectGitState = {
    repo: true,
    branch: 'feature/remote-ui',
    files: [{ path: 'src/app.ts', status: 'M', staged: false }],
    diff: '@@ -1 +1 @@\n-export const ok = false\n+export const ok = true\n',
    diffPath: 'src/app.ts',
  }
  sideSessionId = 'sess-side-1'
  forkedSide: Array<{ alias: string; sessionId: string }> = []

  async ls(_alias: string, path: string) {
    if (path.endsWith('/src')) return [{ name: 'app.ts', type: 'file' as const, size: 20, mtimeMs: 1700000000000 }]
    return this.directoryEntries
  }

  async readRemoteProjectFile(params: { alias: string; cwd: string; path: string }): Promise<RemoteProjectFileContent> {
    const content = this.fileContents.get(params.path) ?? 'file content'
    return { path: params.path, content, size: content.length }
  }

  async writeRemoteProjectFile(params: { alias: string; cwd: string; path: string; content: string }) {
    this.fileContents.set(params.path, params.content)
    return { path: params.path, size: params.content.length }
  }

  async readRemoteProjectGit(_params: { alias: string; cwd: string; path?: string }): Promise<RemoteProjectGitState> {
    return this.gitState
  }

  async forkRemoteSideSession(params: { alias: string; sessionId: string }): Promise<string> {
    this.forkedSide.push(params)
    return this.sideSessionId
  }

  uploadedImages: Array<{ mediaType: string; name?: string; dataBase64: string }> = []

  async uploadRemotePromptImage(params: { mediaType: string; name?: string; dataBase64: string }) {
    this.uploadedImages.push(params)
    return {
      id: `pimg-test-${this.uploadedImages.length}`,
      mediaType: params.mediaType as 'image/png',
      bytes: 1,
      ...(params.name !== undefined ? { name: params.name } : {}),
    }
  }

  branches: Record<string, string | null> = { '/Users/zcl/code/app': 'feature/remote-hero' }

  async sessionMeta(paths: string[], alias?: string) {
    const branches: Record<string, string | null> = {}
    for (const path of paths) branches[path] = this.branches[path] ?? null
    return { device: alias ?? 'local', branches }
  }

  openRemoteProjectsStream(): RemoteProjectsStreamConnection {
    return this.stream
  }
}

const noPanelNavigation = { selectPanel: () => undefined, openSshPanel: () => undefined }

function createController(api: FakeRemoteProjectsApi, options: RemoteProjectsControllerOptions = {}): RemoteProjectsController {
  const ctrl = new RemoteProjectsController(api, noPanelNavigation, options)
  controllers.push(ctrl)
  return ctrl
}

async function mountRemoteSession(api: FakeRemoteProjectsApi): Promise<{ ctrl: RemoteProjectsController; host: HTMLDivElement }> {
  const ctrl = createController(api)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  roots.push(root)
  await act(async () => { root.render(<RemoteSessionView controller={ctrl} />) })
  return { ctrl, host }
}

describe('remote projects UI slots, device dropdown, sidebar tree, and session view', () => {
  it('operator mounting the plugin registers sidebar device selector, hero option, remote hero workspace shadow, and central remote session view in the real SlotCore', async () => {
    // Given a real SlotCore declaring sidebar.session.action, conversation.hero.options, conversation.hero.workspace, and main
    const core = new SlotCore()
    core.register(
      {
        name: 'root',
        children: {
          'sidebar.session.action': { kind: 'hoc', scope: 'root' },
          'conversation.hero.options': { kind: 'list', scope: 'session' },
          'conversation.hero.workspace': { kind: 'single', scope: 'root' },
          'conversation.hero.frame': { kind: 'hoc', scope: 'root' },
          'conversation.hero.agentPreset': { kind: 'single', scope: 'root' },
          'conversation.input.model': { kind: 'single', scope: 'root' },
          'conversation.input.permission': { kind: 'single', scope: 'root' },
          'conversation.session.header.actions': { kind: 'list', scope: 'session' },
          main: { kind: 'keyed', scope: 'root' },
        },
      } as never,
      (() => null) as never,
    )
    for (const name of [
      'conversation.hero.workspace',
      'conversation.hero.agentPreset',
      'conversation.input.model',
      'conversation.input.permission',
    ]) {
      core.register({ name } as never, (() => null) as never)
    }
    const heroContent = document.createElement('div')
    heroContent.setAttribute('data-conversation-content', '')
    heroContent.setAttribute('data-content-phase', 'hero')
    document.body.appendChild(heroContent)
    const ctx = {
      slots: {
        inject: (_key: string, cb: () => () => void) => cb(),
        register: (opts: Record<string, unknown>, comp: unknown) => core.register(opts as never, comp as never),
      },
    } as unknown as ClientContext
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)

    // When registering remote project surfaces with a live sidebar-selector preference
    const sidebarDeviceSelector = new TogglePreference(true)
    const dispose = registerRemoteProjectsSurfaces(ctx, ctrl, api as unknown as SshApi, { showSidebarDeviceSelector: sidebarDeviceSelector })
    const hocEntries = core.entries('sidebar.session.action')
    const heroEntries = core.entries('conversation.hero.options')
    const mainEntries = core.entries('main')

    // Then all official slots hold the expected entries, with the local hero workspace left to the official picker
    expect(hocEntries).toHaveLength(1)
    expect(hocEntries[0]!.options.id).toBe(SIDEBAR_DEVICE_SLOT_ID)
    expect(heroEntries).toHaveLength(2)
    expect(heroEntries.map(entry => entry.options.id)).toEqual([HERO_BRANCH_SLOT_ID, HERO_DEVICE_SLOT_ID])
    expect(mainEntries.some(e => e.options.key === SSH_REMOTE_SESSION_PANEL_ID)).toBe(true)
    expect(core.entries('conversation.hero.frame')).toHaveLength(1)
    expect(core.entries('conversation.session.header.actions').map(entry => entry.options.id)).toEqual([SESSION_HEADER_DEVICE_SLOT_ID])
    expect(core.entries('conversation.hero.workspace')).toHaveLength(1)
    expect(core.entries('conversation.hero.agentPreset')).toHaveLength(1)
    expect(core.entries('conversation.input.model')).toHaveLength(1)
    expect(core.entries('conversation.input.permission')).toHaveLength(1)

    // Then turning the selector off removes only that injected sidebar surface, and turning it on restores it
    sidebarDeviceSelector.set(false)
    expect(core.entries('sidebar.session.action')).toHaveLength(0)
    expect(core.entries('conversation.hero.options')).toHaveLength(2)
    sidebarDeviceSelector.set(true)
    expect(core.entries('sidebar.session.action')[0]?.options.id).toBe(SIDEBAR_DEVICE_SLOT_ID)

    // When the hero targets a remote device the remote controls shadow every local seat and mark the hero
    await act(async () => {
      ctrl.selectHeroDevice('macbook')
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(core.entries('conversation.hero.workspace')).toHaveLength(2)
    expect(core.entries('conversation.hero.workspace')[0]!.options.priority).toBe(-1)
    for (const name of ['conversation.hero.agentPreset', 'conversation.input.model', 'conversation.input.permission']) {
      const entries = core.entries(name)
      expect(entries).toHaveLength(2)
      expect(entries[0]!.options.priority).toBe(-1)
    }
    expect(heroContent.hasAttribute('data-dsh-ssh-remote-hero')).toBe(true)

    // When the hero returns to local every official seat is unshadowed and the marker is cleared
    await act(async () => {
      ctrl.selectHeroDevice('local')
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(core.entries('conversation.hero.workspace')).toHaveLength(1)
    for (const name of ['conversation.hero.agentPreset', 'conversation.input.model', 'conversation.input.permission']) {
      expect(core.entries(name)).toHaveLength(1)
    }
    expect(heroContent.hasAttribute('data-dsh-ssh-remote-hero')).toBe(false)

    // And disposing the plugin clears every remote surface while the official picker remains
    dispose()
    expect(core.entries('sidebar.session.action')).toHaveLength(0)
    expect(core.entries('conversation.hero.options')).toHaveLength(0)
    expect(core.entries('main')).toHaveLength(0)
    expect(core.entries('conversation.session.header.actions')).toHaveLength(0)
    expect(core.entries('conversation.hero.workspace')).toHaveLength(1)
    expect(core.entries('conversation.hero.frame')).toHaveLength(0)
  })

  it('operator shadowHeroSlot ignores embedded heroes for its DOM gate and renders remote model seat only inside main hero scope', async () => {
    // Given an embedded hero in the document but no main hero, and heroDevice set to remote
    const core = new SlotCore()
    core.register(
      {
        name: 'root',
        children: {
          'sidebar.session.action': { kind: 'hoc', scope: 'root' },
          'conversation.hero.options': { kind: 'list', scope: 'session' },
          'conversation.hero.workspace': { kind: 'single', scope: 'root' },
          'conversation.hero.frame': { kind: 'hoc', scope: 'root' },
          'conversation.hero.agentPreset': { kind: 'single', scope: 'session-maybe' },
          'conversation.input.model': { kind: 'single', scope: 'session' },
          'conversation.input.permission': { kind: 'single', scope: 'session' },
          'conversation.session.header.actions': { kind: 'list', scope: 'session' },
          main: { kind: 'keyed', scope: 'root' },
        },
      } as never,
      (() => null) as never,
    )
    for (const name of [
      'conversation.hero.workspace',
      'conversation.hero.agentPreset',
      'conversation.input.model',
      'conversation.input.permission',
    ]) {
      core.register({ name } as never, (() => null) as never)
    }
    const embedded = document.createElement('div')
    embedded.setAttribute('data-conversation-content', '')
    embedded.setAttribute('data-conversation-variant', 'embedded')
    embedded.setAttribute('data-content-phase', 'hero')
    document.body.appendChild(embedded)
    const ctx = {
      slots: {
        inject: (_key: string, cb: () => () => void) => cb(),
        register: (opts: Record<string, unknown>, comp: unknown) => core.register(opts as never, comp as never),
      },
    } as unknown as ClientContext
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    act(() => { ctrl.selectHeroDevice('macbook') })
    expect(document.querySelector(MAIN_HERO_CONTENT_SELECTOR)).toBeNull()

    const dispose = registerRemoteProjectsSurfaces(ctx, ctrl, api as unknown as SshApi, {})
    try {
      await act(async () => { await Promise.resolve(); await Promise.resolve() })

      // Then the embedded hero alone does not trigger model/permission/preset shadows or the hero marker
      expect(embedded.hasAttribute('data-dsh-ssh-remote-hero')).toBe(false)
      expect(core.entries('conversation.input.model')).toHaveLength(1)
      expect(core.entries('conversation.input.permission')).toHaveLength(1)
      expect(core.entries('conversation.hero.agentPreset')).toHaveLength(1)

      // And when a main hero mounts later, the shadows attach while the embedded hero stays unmarked
      const mainHero = document.createElement('div')
      mainHero.setAttribute('data-conversation-content', '')
      mainHero.setAttribute('data-conversation-variant', 'main')
      mainHero.setAttribute('data-content-phase', 'hero')
      document.body.appendChild(mainHero)
      try {
        await act(async () => { await Promise.resolve(); await Promise.resolve() })
        expect(core.entries('conversation.input.model')).toHaveLength(2)
        expect(embedded.hasAttribute('data-dsh-ssh-remote-hero')).toBe(false)
        expect(mainHero.hasAttribute('data-dsh-ssh-remote-hero')).toBe(true)

        // And the shadowed component itself renders the remote model chip only under main-hero frame scope
        const entry = core.entries('conversation.input.model')[0]!
        const ModelComponent = entry.component as (props: Record<string, unknown>) => unknown
        const mountSeat = async (heroScope: boolean): Promise<HTMLElement> => {
          const host = document.createElement('div')
          document.body.appendChild(host)
          const root = createRoot(host)
          roots.push(root)
          const inner = createElement(ModelComponent as never, { controller: ctrl } as never)
          await act(async () => {
            root.render(createElement(HeroRemoteFrameScope, { hero: heroScope }, inner) as never)
          })
          return host
        }
        const mainSeat = await mountSeat(true)
        const embeddedSeat = await mountSeat(false)
        expect(mainSeat.querySelectorAll('[data-ssh-hero-model]')).toHaveLength(1)
        expect(embeddedSeat.querySelectorAll('[data-ssh-hero-model]')).toHaveLength(0)
      } finally {
        mainHero.remove()
      }
    } finally {
      dispose()
    }
    embedded.remove()
  })

  it('operator opening the sidebar device dropdown switches scope, pins a remote device, and hides cleanly in collapsed rail mode', async () => {
    // Given a SidebarDeviceAction mounted in wide mode with two configured SSH devices
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)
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
    const newSession = container.querySelector<HTMLButtonElement>('[data-new-session]')!
    expect(newSession.parentElement).toBe(container)
    expect(trigger.parentElement?.tagName).toBe('SPAN')
    expect(trigger.parentElement?.parentElement).toBe(container)
    expect(trigger.getAttribute('data-dsh-plugin')).toBe('ssh')
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger.textContent).toBe('全部设备')
    expect(trigger.textContent).not.toContain('台远程')
    await act(async () => { trigger.click() })

    const menu = document.body.querySelector('[role="menu"]')!
    expect(menu.getAttribute('role')).toBe('menu')
    const pinButtons = menu.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')
    expect(pinButtons.length).toBe(2)
    expect(pinButtons[0]!.getAttribute('aria-pressed')).toBe('true')
    expect(pinButtons[0]!.getAttribute('aria-label')).toContain('聚合')
    await act(async () => {
      pinButtons[1]!.click()
      await Promise.resolve()
    })
    expect(document.body.querySelector('[role="menu"]')).toBe(menu)
    expect(pinButtons[1]!.getAttribute('aria-pressed')).toBe('true')

    const macItem = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
      .find(b => b.textContent?.includes('macbook'))!
    await act(async () => { macItem.click() })

    // Then the controller reflects macbook as selected device and gpu-box as enabled, and rail mode passes only children through
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(ctrl.getSnapshot().selectedDevice).toBe('macbook')
    expect(ctrl.getSnapshot().devices.find(d => d.alias === 'gpu-box')?.enabled).toBe(true)
    expect(trigger.textContent).toBe('macbook')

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

  it('operator computing sidebar menu frame keeps the dropdown aligned to the row and bounded by sidebar and viewport', () => {
    // Given standard, narrow, collapsed-rail-adjacent and mobile sidebar geometries
    const geometries = [
      { rowLeft: 11, rowWidth: 256, sidebarLeft: 0, sidebarRight: 280, viewportWidth: 1280 },
      { rowLeft: 8, rowWidth: 214, sidebarLeft: 0, sidebarRight: 230, viewportWidth: 1280 },
      { rowLeft: 4, rowWidth: 140, sidebarLeft: 0, sidebarRight: 150, viewportWidth: 480 },
      { rowLeft: 12, rowWidth: 336, sidebarLeft: 0, sidebarRight: 360, viewportWidth: 360 },
    ]

    // When computing menu frames for each geometry
    const [standard, narrowSidebar, tinySidebar, mobile] = geometries.map(g => computeSidebarMenuFrame(g))

    // Then normal and narrow menus stay inside the sidebar pane while tiny sidebars fall back within viewport margins
    expect(standard).toEqual({ left: 11, width: 256 })
    expect(narrowSidebar).toEqual({ left: 8, width: 214 })
    expect(narrowSidebar.left + narrowSidebar.width).toBeLessThanOrEqual(230)
    expect(tinySidebar.left).toBeGreaterThanOrEqual(8)
    expect(tinySidebar.left + tinySidebar.width).toBeLessThanOrEqual(480 - 8)
    expect(mobile.left + mobile.width).toBeLessThanOrEqual(360 - 8)
  })

  it('operator using the sidebar device menu sees pinned footer actions, distinct status labels, and keyboard focus handling', async () => {
    // Given three devices covering online (pinned), idle (unpinned) and offline states inside a sidebar row
    const api = new FakeRemoteProjectsApi()
    api.devices.push({
      alias: 'dead-host',
      host: '10.0.0.9',
      user: 'zcl',
      port: 22,
      enabled: false,
      status: 'offline',
      dshAvailable: true,
      stale: false,
      projects: [],
      ungroupedSessions: [],
    })
    const ctrl = createController(api)
    controllers.push(ctrl)
    const sidebarPane = document.createElement('div')
    sidebarPane.setAttribute('data-pane', 'sidebar')
    document.body.appendChild(sidebarPane)
    const rowHost = document.createElement('div')
    sidebarPane.appendChild(rowHost)
    rowHost.getBoundingClientRect = () => ({
      x: 11, y: 60, left: 11, top: 60, right: 267, bottom: 98, width: 256, height: 38,
      toJSON: () => ({}),
    }) as DOMRect
    sidebarPane.getBoundingClientRect = () => ({
      x: 0, y: 0, left: 0, top: 0, right: 280, bottom: 800, width: 280, height: 800,
      toJSON: () => ({}),
    }) as DOMRect
    const slotHost = document.createElement('div')
    slotHost.setAttribute('data-slot', 'sidebar.session.action')
    rowHost.appendChild(slotHost)
    const root = createRoot(slotHost)
    roots.push(root)

    await act(async () => {
      root.render(
        <SidebarDeviceAction wide={true} controller={ctrl}>
          <button type="button" data-new-session="">New Session</button>
        </SidebarDeviceAction>,
      )
    })
    const trigger = slotHost.querySelector<HTMLButtonElement>('[data-ssh-device-selector]')!

    // When opening the menu, body-level frame variables align the card to the row and scope rows carry clean labels
    await act(async () => { trigger.click() })
    const menu = document.body.querySelector<HTMLElement>('[role="menu"]')!
    expect(document.body.style.getPropertyValue('--ssh-sidebar-menu-left')).toBe('11px')
    expect(document.body.style.getPropertyValue('--ssh-sidebar-menu-width')).toBe('256px')
    expect(document.body.style.getPropertyValue('--ssh-sidebar-menu-max-height')).toMatch(/^\d+px$/)
    const radios = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
    expect(radios.map(b => b.textContent?.slice(0, 4))).toContain('全部设备')
    expect(radios.find(b => b.textContent === '全部设备')?.getAttribute('aria-checked')).toBe('true')
    expect(radios.find(b => b.textContent === '本机')?.getAttribute('aria-checked')).toBe('false')
    expect(menu.textContent).not.toContain('1 台远程')

    // And remote rows reserve their right edge for pins only while offline/idle states read distinctly
    const macMain = radios.find(b => b.textContent?.includes('macbook'))!
    const gpuMain = radios.find(b => b.textContent?.includes('gpu-box'))!
    const deadMain = radios.find(b => b.textContent?.includes('dead-host'))!
    expect(macMain.querySelector('svg')).toBeNull()
    expect(gpuMain.textContent).toContain('10.0.0.5')
    expect(deadMain.textContent).toContain('离线')
    expect(deadMain.textContent).not.toContain('10.0.0.9')
    expect(deadMain.title).toContain('10.0.0.9')
    const pinButtons = [...menu.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')]
    expect(pinButtons).toHaveLength(3)
    expect(pinButtons.every(b => b.getAttribute('role') === null)).toBe(true)

    // And footer actions stay outside the scrolling radio list with native menuitem semantics
    const footerButtons = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')]
    expect(footerButtons.map(b => b.textContent)).toEqual(['刷新远程项目', '添加远程项目…', '管理 SSH 设备'])

    // When navigating from the trigger with ArrowDown then pressing Escape, focus enters the menu and returns to the trigger
    await act(async () => {
      trigger.focus()
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    expect(document.activeElement?.getAttribute('role')).toBe('menuitemradio')
    expect(document.activeElement?.textContent).toBe('全部设备')
    await act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(document.body.style.getPropertyValue('--ssh-sidebar-menu-left')).toBe('')
    expect(document.body.style.getPropertyValue('--ssh-sidebar-menu-max-height')).toBe('')

    // When reopening and triggering refresh from the pinned footer, the menu closes and requests a forced sync
    await act(async () => { trigger.click() })
    const reopened = document.body.querySelector<HTMLElement>('[role="menu"]')!
    const syncBtn = [...reopened.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')]
      .find(b => b.textContent?.includes('刷新远程项目'))!
    await act(async () => {
      syncBtn.click()
      await Promise.resolve()
    })
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
    expect(api.syncCalls.at(-1)).toEqual({ force: true })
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

  it('operator sending a prompt in an open remote session sees the sidebar row spin until the turn clears', async () => {
    // Given a sidebar with one idle remote session and its remote session view open on the shared controller
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)
    const scrollport = document.createElement('div')
    scrollport.setAttribute('data-sidebar-scrollport', '')
    document.body.appendChild(scrollport)
    let unmountSidebar!: () => void
    await act(async () => { unmountSidebar = mountSidebarRemoteProjects(ctrl, api as unknown as SshApi) })
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      api.stream.emitOpen()
    })
    const row = (): Element | null => scrollport.querySelector('[data-ssh-remote-session="macbook:sess-mac-1"]')
    expect(row()?.querySelector('[data-state="ongoing"]')).toBeNull()

    // When the operator sends a prompt before any device sync or watch delta arrives
    await act(async () => { ctrl.sendPrompt('Run tests on mac') })

    // Then the sidebar row immediately shows the native ongoing spinner for the streaming turn
    expect(row()?.querySelectorAll('[data-state="ongoing"]')).toHaveLength(1)

    // When the remote turn fails and clears the streaming turn
    await act(async () => {
      api.stream.emitFrame({ type: 'turn_started', requestId: 'req-1', runId: 'run-1', alias: 'macbook', cwd: '/Users/zcl/code/app', sessionId: 'sess-mac-1' })
      api.stream.emitFrame({ type: 'error', requestId: 'req-1', error: 'remote turn failed' })
    })

    // Then the spinner stops and the sidebar summary reports idle
    expect(row()?.querySelector('[data-state="ongoing"]')).toBeNull()
    expect(ctrl.getSnapshot().devices[0]?.projects[0]?.sessions.find(session => session.id === 'sess-mac-1')?.running).toBe(false)

    await act(async () => { unmountSidebar() })
  })

  it('operator recovering from a transient stream drop keeps running state and clears transport error on reconnect snapshot', async () => {
    vi.useFakeTimers()
    try {
      // Given an active streaming turn on a remote session
      const api = new FakeRemoteProjectsApi()
      const ctrl = createController(api)
      await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
      await act(async () => {
        ctrl.openRemoteSession({
          alias: 'macbook',
          projectPath: '/Users/zcl/code/app',
          projectTitle: 'mac-app',
          sessionId: 'sess-mac-1',
          sessionTitle: 'Optimize build speed',
        })
        api.stream.emitOpen()
      })
      await act(async () => { ctrl.sendPrompt('Render the full video') })
      expect(ctrl.getSnapshot().activeSession?.streamingTurn?.prompt).toBe('Render the full video')
      expect(ctrl.getSnapshot().activeSession?.running).toBe(true)

      // When the WebSocket drops unexpectedly
      await act(async () => {
        api.stream.onClose?.('connection closed')
      })

      // Then the session stays marked running while reconnecting instead of flipping idle or cancelling
      expect(ctrl.getSnapshot().activeSession?.running).toBe(true)
      expect(ctrl.getSnapshot().activeSession?.error).toBe('connection closed')

      // When reconnect and initial watch snapshot complete while remote turn is still running
      await act(async () => {
        vi.advanceTimersByTime(2_000)
        await Promise.resolve()
      })
      await act(async () => {
        api.stream.emitOpen()
        api.stream.emitFrame({ type: 'snapshot', page: { ...api.earlierPage, running: true } })
      })

      // Then the transport error is cleared and running state stays true
      expect(ctrl.getSnapshot().activeSession?.error).toBeNull()
      expect(ctrl.getSnapshot().activeSession?.running).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('operator keeping a real turn or send error that arrives after reconnect before the health snapshot', async () => {
    vi.useFakeTimers()
    try {
      // Given a stream drop during a running prompt that leaves a transport error
      const api = new FakeRemoteProjectsApi()
      const ctrl = createController(api)
      await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
      await act(async () => {
        ctrl.openRemoteSession({
          alias: 'macbook',
          projectPath: '/Users/zcl/code/app',
          projectTitle: 'mac-app',
          sessionId: 'sess-mac-1',
          sessionTitle: 'Optimize build speed',
        })
        api.stream.emitOpen()
      })
      await act(async () => { ctrl.sendPrompt('Render the full video') })
      const requestId = ctrl.getSnapshot().activeSession?.streamingTurn?.requestId
      await act(async () => { api.stream.onClose?.('connection closed') })

      // When socket reconnects and a real turn error arrives before the watch snapshot and watching status
      await act(async () => {
        vi.advanceTimersByTime(2_000)
        await Promise.resolve()
      })
      await act(async () => {
        api.stream.emitFrame({ type: 'error', requestId, error: 'provider quota exhausted' })
      })
      expect(ctrl.getSnapshot().activeSession?.error).toBe('provider quota exhausted')

      // And healthy snapshot and watching status arrive afterwards
      await act(async () => {
        api.stream.emitFrame({ type: 'snapshot', page: { ...api.earlierPage, running: false } })
        api.stream.emitFrame({ type: 'status', alias: 'macbook', sessionId: 'sess-mac-1', state: 'watching' })
      })

      // Then the real error banner is preserved rather than wiped by the transport-error cleanup
      expect(ctrl.getSnapshot().activeSession?.error).toBe('provider quota exhausted')
    } finally {
      vi.useRealTimers()
    }
  })

  it('operator streaming the first turn of a remote draft sees the new sidebar row spin while the device summary lags', async () => {
    // Given a sidebar host and a remote draft turn with no session id yet
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)
    const scrollport = document.createElement('div')
    scrollport.setAttribute('data-sidebar-scrollport', '')
    document.body.appendChild(scrollport)
    let unmountSidebar!: () => void
    await act(async () => { unmountSidebar = mountSidebarRemoteProjects(ctrl, api as unknown as SshApi) })
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => {
      ctrl.startNewRemoteSession({ alias: 'macbook', projectPath: '/Users/zcl/code/app', projectTitle: 'mac-app' })
      api.stream.emitOpen()
      ctrl.sendPrompt('make lesson three video')
    })

    // When the host assigns the new session id while the remote summary still reports the session idle
    api.devices[0]!.projects[0]!.sessions = [{
      id: 'sess-new-1',
      workspaceId: 'ws-mac-1',
      cwd: '/Users/zcl/code/app',
      title: 'make lesson three video',
      createdAt: 1797000000000,
      updatedAt: 1797000000000,
      pinned: false,
      archived: false,
      blank: false,
      running: false,
      turns: 0,
      steps: 0,
    }]
    await act(async () => {
      api.stream.emitFrame({ type: 'turn_started', requestId: 'req-1', runId: 'run-1', alias: 'macbook', cwd: '/Users/zcl/code/app' })
      api.stream.emitFrame({
        type: 'turn_event',
        runId: 'run-1',
        alias: 'macbook',
        sessionId: 'sess-new-1',
        event: { kind: 'session', sessionId: 'sess-new-1' },
      })
    })
    const row = (): Element | null => scrollport.querySelector('[data-ssh-remote-session="macbook:sess-new-1"]')

    // Then the new sidebar row appears with the native ongoing spinner despite the idle summary
    await act(async () => { await vi.waitFor(() => { expect(row()?.textContent).toContain('make lesson three video') }) })
    expect(row()?.querySelectorAll('[data-state="ongoing"]')).toHaveLength(1)

    // When a device refresh returns the still-lagging idle summary
    await act(async () => { await ctrl.syncDevices({ alias: 'macbook' }) })

    // Then the streaming row keeps its spinner
    expect(row()?.querySelectorAll('[data-state="ongoing"]')).toHaveLength(1)

    // When the turn completes and the durable snapshot reports the session idle
    api.earlierPage = {
      ...api.earlierPage,
      sessionId: 'sess-new-1',
      title: 'make lesson three video',
      items: [{ seq: 2, time: 1797000002000, kind: 'user', text: 'make lesson three video' }],
      earliestSeq: 2,
      latestSeq: 2,
      totalItems: 1,
      running: false,
    }
    await act(async () => {
      api.stream.emitFrame({ type: 'turn_done', requestId: 'req-1', runId: 'run-1', alias: 'macbook', sessionId: 'sess-new-1', ok: true, durationMs: 40 })
    })

    // Then the spinner clears
    await act(async () => { await vi.waitFor(() => { expect(row()?.querySelector('[data-state="ongoing"]')).toBeNull() }) })

    await act(async () => { unmountSidebar() })
  })

  it('operator watching a running remote turn sees the sidebar spinner and stop control clear when the host turn settles idle', async () => {
    // Given a sidebar and session view on a remote session whose durable snapshot reports a running turn
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)
    const scrollport = document.createElement('div')
    scrollport.setAttribute('data-sidebar-scrollport', '')
    document.body.appendChild(scrollport)
    let unmountSidebar!: () => void
    await act(async () => { unmountSidebar = mountSidebarRemoteProjects(ctrl, api as unknown as SshApi) })
    const viewHost = document.createElement('div')
    document.body.appendChild(viewHost)
    const viewRoot = createRoot(viewHost)
    roots.push(viewRoot)
    await act(async () => { viewRoot.render(<RemoteSessionView controller={ctrl} />) })
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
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
          items: [{ seq: 2, time: 1797000002000, kind: 'user', text: 'continue' }],
          earliestSeq: 2,
          latestSeq: 2,
          hasMoreBefore: false,
          totalItems: 1,
          running: true,
          transport: { mode: 'remote-projected', compressed: true, wireBytes: 120, durationMs: 4 },
        },
      })
    })
    const row = (): Element | null => scrollport.querySelector('[data-ssh-remote-session="macbook:sess-mac-1"]')

    // Then the sidebar row spins and the composer offers a stop control while the watched turn is running
    expect(row()?.querySelectorAll('[data-state="ongoing"]')).toHaveLength(1)
    expect(viewHost.querySelectorAll('[data-ssh-composer-stop]')).toHaveLength(1)

    // When the owning host turn settles idle and the watcher sends an empty running=false delta
    await act(async () => {
      api.stream.emitFrame({
        type: 'delta',
        alias: 'macbook',
        sessionId: 'sess-mac-1',
        items: [],
        latestSeq: 2,
        running: false,
        transport: { mode: 'unchanged', compressed: false, wireBytes: 0, durationMs: 1 },
      })
    })

    // Then the sidebar spinner and stop control clear and the send control returns
    expect(row()?.querySelectorAll('[data-state="ongoing"]')).toHaveLength(0)
    expect(viewHost.querySelectorAll('[data-ssh-composer-stop]')).toHaveLength(0)
    expect(viewHost.querySelectorAll('[data-ssh-composer-send]')).toHaveLength(1)

    await act(async () => { unmountSidebar() })
  })

  it('operator submitting the hero composer with a remote workspace selected sends to that remote project instead of a local session', async () => {
    // Given a controller whose hero targets macbook and its mac-app project
    const api = new FakeRemoteProjectsApi()
    const selectedPanels: Array<string | null> = []
    const ctrl = new RemoteProjectsController(api, {
      selectPanel: (id) => { selectedPanels.push(id) },
      openSshPanel: () => undefined,
    })
    controllers.push(ctrl)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    act(() => {
      ctrl.selectHeroDevice('macbook')
      ctrl.selectHeroWorkspace({ alias: 'macbook', projectPath: '/Users/zcl/code/app', projectTitle: 'mac-app' })
    })
    expect(ctrl.getSnapshot().activeSession).toBeNull()

    // And the official hero composer DOM with a draft
    const content = document.createElement('div')
    content.setAttribute('data-conversation-content', '')
    content.setAttribute('data-content-phase', 'hero')
    const card = document.createElement('div')
    card.setAttribute('data-composer-card', '')
    const input = document.createElement('div')
    input.setAttribute('data-composer-input', '')
    input.setAttribute('contenteditable', 'true')
    card.setAttribute('data-composer-session', 'local-draft-hero')
    input.textContent = 'ship it'
    let setDraftCalls: string[] = []
    let removedAttachmentIds: string[] = []
    const draftAttachmentIds: string[] = ['draft-img-1']
    const inputFacade = {
      setDraft(text: string) {
        setDraftCalls.push(text)
        input.textContent = text
      },
      removeAttachment(id: string) {
        removedAttachmentIds.push(id)
        return true
      },
      state: { getSnapshot: () => ({ attachmentIds: draftAttachmentIds }) },
    }
    const scopeFace = { sessionId: 'local-draft-hero' }
    const scopedIds: string[] = []
    const heroInputCtx = {
      get: (name: string): unknown => {
        if (name === 'sessions') {
          return {
            scope: (id: string) => {
              scopedIds.push(id)
              return id === 'local-draft-hero' ? scopeFace : undefined
            },
          }
        }
        if (name === 'conversation') {
          return { input: { for: (scope: unknown) => {
            expect(scope).toBe(scopeFace)
            return inputFacade
          } } }
        }
        return undefined
      },
    }
    const attach = document.createElement('button')
    attach.textContent = '添加'
    const send = document.createElement('button')
    send.textContent = '发送'
    card.append(input, attach, send)
    content.append(card)
    document.body.append(content)
    const unmount = mountHeroRemoteSubmit(ctrl, heroInputCtx)

    // When pressing Enter in the hero composer
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      await Promise.resolve()
    })

    // Then a remote draft session starts for macbook and carries the prompt while the local editor clears
    expect(ctrl.getSnapshot().activeSession?.alias).toBe('macbook')
    expect(ctrl.getSnapshot().activeSession?.projectPath).toBe('/Users/zcl/code/app')
    expect(ctrl.getSnapshot().activeSession?.streamingTurn?.prompt).toBe('ship it')
    expect(selectedPanels).toContain(SSH_REMOTE_SESSION_PANEL_ID)
    expect(setDraftCalls).toEqual([''])
    expect(removedAttachmentIds).toEqual(['draft-img-1'])
    expect(scopedIds).toEqual(['local-draft-hero'])
    expect(input.textContent).toBe('')
    expect('__lexicalEditor' in input).toBe(false)

    // When the operator types another prompt and clicks the primary send button
    input.textContent = 'second prompt'
    await act(async () => { send.click(); await Promise.resolve() })

    // Then the remote session receives that prompt too and the local composer clears again
    expect(ctrl.getSnapshot().activeSession?.streamingTurn?.prompt).toBe('second prompt')
    expect(input.textContent).toBe('')
    expect(setDraftCalls).toEqual(['', ''])

    unmount()
    content.remove()
  })

  it('operator hero remote submit without an input facade clears via DOM editing without Lexical private fields', async () => {
    // Given a hero draft whose input element carries no Lexical editor private property
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    act(() => {
      ctrl.selectHeroDevice('macbook')
      ctrl.selectHeroWorkspace({ alias: 'macbook', projectPath: '/Users/zcl/code/app', projectTitle: 'mac-app' })
    })
    const content = document.createElement('div')
    content.setAttribute('data-conversation-content', '')
    content.setAttribute('data-content-phase', 'hero')
    const card = document.createElement('div')
    card.setAttribute('data-composer-card', '')
    const input = document.createElement('div')
    input.setAttribute('data-composer-input', '')
    input.textContent = 'plain fallback draft'
    card.appendChild(input)
    content.appendChild(card)
    document.body.appendChild(content)
    const unmount = mountHeroRemoteSubmit(ctrl)
    try {
      // When Enter submits to the remote project
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        await Promise.resolve()
      })

      // Then the draft clears via the DOM fallback without any Lexical private field access
      expect(ctrl.getSnapshot().activeSession?.streamingTurn?.prompt).toBe('plain fallback draft')
      expect(input.textContent).toBe('')
      expect('__lexicalEditor' in input).toBe(false)
    } finally {
      unmount()
      content.remove()
    }
  })

  it('operator selecting a remote hero device sees that device projects in the workspace picker and can open or add one', async () => {
    // Given a controller whose hero execution device is macbook and an official workspace chip anchor
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => { ctrl.selectHeroDevice('macbook') })
    const anchor = document.createElement('button')
    anchor.innerHTML = '<span class="official_label">dsh-web</span>'
    document.body.appendChild(anchor)
    const anchorRef = { current: anchor }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)
    const closed = vi.fn()

    // When the remote workspace picker opens on that device
    await act(async () => {
      root.render(<HeroRemoteWorkspacePicker controller={ctrl} open={true} anchorRef={anchorRef} onClose={closed} />)
    })

    // Then the chip names the remote workspace state and the menu lists the device projects instead of local ones
    expect(anchor.textContent).not.toBe('dsh-web')
    const menu = document.body.querySelector('[role="menu"]')!
    expect(menu.textContent).toContain('mac-app')
    expect(menu.textContent).not.toContain('dsh-web')
    expect(menu.textContent).toContain('添加远程项目')

    // When the operator picks macbook's project
    const projectButton = [...menu.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent?.includes('mac-app'))!
    await act(async () => { projectButton.click() })

    // Then the chosen project stays pending on the home hero and the chip remembers its title
    expect(closed).toHaveBeenCalled()
    expect(ctrl.getSnapshot().activeSession).toBeNull()
    expect(ctrl.getSnapshot().heroWorkspace).toEqual({
      alias: 'macbook',
      path: '/Users/zcl/code/app',
      title: 'mac-app',
    })
    expect(anchor.textContent).toContain('mac-app')

    // When the operator opens the picker again and chooses add remote project
    await act(async () => {
      root.render(<HeroRemoteWorkspacePicker controller={ctrl} open={true} anchorRef={anchorRef} onClose={closed} />)
    })
    const addButton = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menu"] button')]
      .find(button => button.textContent?.includes('添加远程项目'))!
    await act(async () => { addButton.click() })
    expect(ctrl.getSnapshot().addProjectDialogOpen).toBe(true)
    expect(ctrl.getSnapshot().addProjectDefaultAlias).toBe('macbook')

    // When the picker unmounts, the official chip label is restored
    await act(async () => { root.render(<></>) })
    expect(anchor.textContent).toBe('dsh-web')
  })

  it('operator selecting a remote device from the New Session hero dropdown targets the hero without duplicating project selection', async () => {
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

    // When opening the hero dropdown
    const trigger = container.querySelector<HTMLButtonElement>('[data-ssh-hero-device]')!
    await act(async () => { trigger.click() })
    const menu = document.body.querySelector('[data-ssh-hero-device-menu]')!
    // Then it offers execution devices only and leaves projects and project management to the workspace picker
    expect(menu.textContent).not.toContain('全部设备')
    expect(menu.textContent).toContain('本机')
    expect(menu.textContent).toContain('macbook')
    expect(menu.textContent).not.toContain('mac-app')
    expect(menu.textContent).not.toContain('/Users/zcl/code/app')
    expect(menu.textContent).not.toContain('添加远程项目')
    expect(menu.textContent).not.toContain('管理 SSH 设备')

    // When picking macbook
    const macBtn = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
      .find(b => b.textContent?.includes('macbook'))!
    await act(async () => { macBtn.click() })

    // Then the hero targets macbook without changing the sidebar filter or opening a draft session
    expect(ctrl.getSnapshot().heroDevice).toBe('macbook')
    expect(ctrl.getSnapshot().selectedDevice).toBe('all')
    expect(ctrl.getSnapshot().activeSession).toBeNull()
    expect(selectedPanels).toEqual([])
    expect(trigger.textContent).toContain('macbook')

    // When reopening the menu and picking the local device
    await act(async () => { trigger.click() })
    const reopened = document.body.querySelector('[data-ssh-hero-device-menu]')!
    const localBtn = [...reopened.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
      .find(b => b.textContent?.trim() === '本机')!
    await act(async () => { localBtn.click() })
    // Then the hero device returns to local
    expect(ctrl.getSnapshot().heroDevice).toBe('local')
    expect(trigger.textContent).toContain('本机')
  })

  it('operator choosing remote model, permission, preset, and workspace sees the remote branch and sends those remote choices', async () => {
    // Given a controller targeting macbook with remote model and preset metadata
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => { ctrl.selectHeroDevice('macbook') })
    await act(async () => {
      ctrl.selectHeroWorkspace({ alias: 'macbook', projectPath: '/Users/zcl/code/app', projectTitle: 'mac-app' })
      await Promise.resolve()
      await Promise.resolve()
    })

    // When the remote hero controls render
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)
    await act(async () => {
      root.render(
        <>
          <HeroRemoteBranchChip controller={ctrl} />
          <HeroRemoteModelControl controller={ctrl} />
          <HeroRemotePermissionControl controller={ctrl} />
          <HeroRemoteAgentPresetControl controller={ctrl} />
        </>,
      )
    })

    // Then the branch, model, effort, permission, and preset all come from the remote host
    expect(host.querySelector('[data-ssh-hero-branch]')?.textContent).toBe('feature/remote-hero')
    const modelTrigger = host.querySelector<HTMLButtonElement>('[data-ssh-hero-model]')!
    expect(modelTrigger.textContent).toContain('Remote Flash')
    expect(modelTrigger.textContent).toContain('High')
    const permissionTrigger = host.querySelector<HTMLButtonElement>('[data-ssh-hero-permission]')!
    expect(permissionTrigger.textContent).toContain('工作区内修改')
    const presetTrigger = host.querySelector<HTMLButtonElement>('[data-ssh-hero-preset]')!
    expect(presetTrigger.textContent).toContain('Remote Preset')

    // When the operator changes the remote model, permission, and preset
    await act(async () => { modelTrigger.click() })
    const modelMenu = document.body.querySelector('[data-ssh-hero-model-menu]')!
    const proButton = [...modelMenu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
      .find(button => button.textContent?.includes('Remote Pro'))!
    await act(async () => { proButton.click() })
    expect(ctrl.getSnapshot().heroModel).toMatchObject({ provider: 'remote-provider', model: 'remote-pro' })

    await act(async () => { permissionTrigger.click() })
    const permissionMenu = document.body.querySelector('[data-ssh-hero-permission-menu]')!
    const fullAccessButton = [...permissionMenu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
      .find(button => button.textContent?.includes('完全权限'))!
    await act(async () => { fullAccessButton.click() })
    expect(ctrl.getSnapshot().heroPermissionMode).toBe('danger-full-access')

    await act(async () => { presetTrigger.click() })
    const presetMenu = document.body.querySelector('[role="menu"]')!
    const secondPresetButton = [...presetMenu.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent?.includes('Second Preset'))!
    await act(async () => { secondPresetButton.click() })
    expect(ctrl.getSnapshot().heroAgentPreset).toBe('second-preset')

    // Then sending from the hero applies those remote choices to the new remote session frame
    await act(async () => {
      ctrl.sendHeroRemotePrompt('remote hero prompt')
      api.stream.emitOpen()
      await Promise.resolve()
    })
    const active = ctrl.getSnapshot().activeSession!
    expect(active.alias).toBe('macbook')
    expect(active.model).toBe('remote-pro')
    expect(active.permissionMode).toBe('danger-full-access')
    expect(active.agentPreset).toBe('second-preset')
    const sent = api.stream.sent.find(frame => frame.type === 'send')
    expect(sent).toMatchObject({
      type: 'send',
      alias: 'macbook',
      cwd: '/Users/zcl/code/app',
      prompt: 'remote hero prompt',
      permissionMode: 'danger-full-access',
      provider: 'remote-provider',
      model: 'remote-pro',
      agentPreset: 'second-preset',
    })
  })

  it('operator choosing a headless-discovered preset without a remote default sees a placeholder and localized built-in name', async () => {
    // Given a remote device whose presets came from headless discovery with no default preset
    const api = new FakeRemoteProjectsApi()
    api.devices[0]!.agentPresets = [
      { id: 'standard', order: 1 },
      { id: 'liangshen', name: '梁神模式', order: 4 },
    ]
    const ctrl = createController(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => { ctrl.selectHeroDevice('macbook') })

    // When the hero preset control renders
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)
    await act(async () => {
      root.render(<HeroRemoteAgentPresetControl controller={ctrl} />)
    })

    // Then it shows the placeholder until the operator picks a preset, and built-in names are localized
    const trigger = host.querySelector<HTMLButtonElement>('[data-ssh-hero-preset]')!
    expect(trigger.textContent).toContain('远端默认预设')
    await act(async () => { trigger.click() })
    const menu = document.body.querySelector('[role="menu"]')!
    const standardButton = [...menu.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent?.includes('标准模式'))!
    await act(async () => { standardButton.click() })
    expect(ctrl.getSnapshot().heroAgentPreset).toBe('standard')
  })

it('operator leaving a remote session or filtering devices updates local region visibility, unsubscribes WS, and clears highlight', async () => {
    // Given an active remote session mounted with the left sidebar tree and sibling local workspace region
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)

    const scrollport = document.createElement('div')
    scrollport.setAttribute('data-sidebar-scrollport', '')
    const localRegion = document.createElement('div')
    localRegion.setAttribute('data-slot', 'sidebar.workspaces')
    scrollport.appendChild(localRegion)
    document.body.appendChild(scrollport)

    let unmountSidebar: () => void = () => undefined
    await act(async () => { unmountSidebar = mountSidebarRemoteProjects(ctrl, api as unknown as SshApi) })
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })

    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Fix login redirect',
      })
      api.stream.emitOpen()
    })

    // When filtering to single remote device, then local only, then all, then leaving the remote session panel
    await act(async () => { ctrl.selectDevice('macbook') })
    await act(async () => { await Promise.resolve() })
    expect(localRegion.style.display).toBe('none')

    await act(async () => { ctrl.selectDevice('local') })
    await act(async () => { await Promise.resolve() })
    expect(localRegion.style.display).toBe('')
    expect(scrollport.querySelector('[data-ssh-remote-projects-tree]')).toBeNull()

    await act(async () => { ctrl.selectDevice('all') })
    await act(async () => { await Promise.resolve() })

    await act(async () => {
      api.stream.emitFrame({
        type: 'delta',
        alias: 'macbook',
        sessionId: 'sess-mac-1',
        items: [],
        latestSeq: 10,
        running: false,
        title: 'Updated live title',
        transport: { mode: 'remote-projected', compressed: true, wireBytes: 90, durationMs: 5 },
      })
      ctrl.backToLocalConversation()
      ctrl.syncPanelSelection(null)
    })

    // Then sidebar session metadata synced live, exactly one unsubscribe was emitted, and panelActive cleared highlight
    const updatedSummary = ctrl.getSnapshot().devices[0]?.projects[0]?.sessions.find(s => s.id === 'sess-mac-1')
    expect(updatedSummary?.running).toBe(false)
    expect(updatedSummary?.title).toBe('Updated live title')
    expect(api.stream.sent.filter(f => f.type === 'unsubscribe' && f.sessionId === 'sess-mac-1')).toHaveLength(1)
    expect(ctrl.getSnapshot().panelActive).toBe(false)

    await act(async () => { unmountSidebar() })
  })

it('operator sidebar seating uses stable tree hooks and detaches when search results replace the official tree', async () => {
  // Given an official sidebar scrollport whose list area holds the session tree at HoverCardGroup depth
  const api = new FakeRemoteProjectsApi()
  const ctrl = createController(api)
  const scrollport = document.createElement('div')
  scrollport.setAttribute('data-sidebar-scrollport', '')
  const region = document.createElement('div')
  region.setAttribute('data-slot', 'sidebar.workspaces')
  const listArea = document.createElement('div')
  listArea.setAttribute('data-sidebar-list-area', '')
  const treeBody = document.createElement('div')
  const tree = document.createElement('div')
  tree.setAttribute('role', 'tree')
  treeBody.appendChild(tree)
  listArea.appendChild(treeBody)
  region.appendChild(listArea)
  scrollport.appendChild(region)
  document.body.appendChild(scrollport)
  let unmount: () => void = () => undefined
  const hostAttr = SIDEBAR_REMOTE_PROJECTS_HOST_ATTR
  try {
    await act(async () => { unmount = mountSidebarRemoteProjects(ctrl, api as unknown as SshApi) })
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => { ctrl.selectDevice('macbook'); await Promise.resolve() })

    expect(tree.querySelectorAll('[' + hostAttr + ']')).toHaveLength(1)
    const localChild = document.createElement('div')
    tree.appendChild(localChild)
    await act(async () => { await Promise.resolve() })
    expect(localChild.style.display).toBe('none')

    // When search results replace the session tree (nested one wrapper level deeper inside listArea)
    treeBody.removeChild(tree)
    const searchList = document.createElement('div')
    const searchTree = document.createElement('div')
    searchTree.setAttribute('role', 'tree')
    searchList.appendChild(searchTree)
    treeBody.appendChild(searchList)
    await act(async () => { await Promise.resolve(); await Promise.resolve() })

    // Then remote seating detaches instead of mounting into search results, and filter hiding is restored
    expect(searchTree.querySelector('[' + hostAttr + ']')).toBeNull()
    expect(document.querySelector('[' + hostAttr + ']')).toBeNull()
    expect(localChild.style.display).toBe('')
  } finally {
    unmount()
    scrollport.remove()
  }
})

  it('operator completing a first remote turn sees no empty flash, single snapshot read, and preserved hasMoreBefore after manual refresh', async () => {
    // Given a draft remote session whose first turn completes via WS and an API tracking readRemoteSession calls
    const api = new FakeRemoteProjectsApi()
    let readCalls = 0
    let resolveRead: ((page: RemoteSessionPage) => void) | undefined
    const origRead = api.readRemoteSession.bind(api)
    api.readRemoteSession = async (params) => {
      readCalls += 1
      if (params?.beforeSeq !== undefined) return origRead(params)
      return new Promise<RemoteSessionPage>((resolve) => { resolveRead = resolve })
    }

    const ctrl = createController(api)

    await act(async () => {
      ctrl.startNewRemoteSession({ alias: 'macbook', projectPath: '/Users/zcl/code/app', projectTitle: 'mac-app' })
      api.stream.emitOpen()
      ctrl.sendPrompt('hello remote')
    })

    // When turn_done arrives before the persisted snapshot fetch resolves
    await act(async () => {
      api.stream.emitFrame({ type: 'turn_started', requestId: 'req-1', runId: 'run-1', alias: 'macbook', cwd: '/Users/zcl/code/app' })
      api.stream.emitFrame({ type: 'turn_done', requestId: 'req-1', runId: 'run-1', alias: 'macbook', sessionId: 'sess-new-1', ok: true, durationMs: 40 })
    })

    // Then streamingTurn remains rendered (no empty-state flash) and only one snapshot fetch is in flight
    expect(ctrl.getSnapshot().activeSession?.streamingTurn?.requestId).toBe('req-1')
    expect(readCalls).toBe(1)

    await act(async () => {
      resolveRead?.({
        alias: 'macbook',
        sessionId: 'sess-new-1',
        fileVersion: '200:100',
        unchanged: false,
        items: [
          { seq: 2, time: 1797000002000, kind: 'user', text: 'hello remote' },
          { seq: 3, time: 1797000003000, kind: 'assistant', text: 'hi back' },
        ],
        earliestSeq: 2,
        latestSeq: 3,
        hasMoreBefore: true,
        totalItems: 3,
        running: false,
        transport: { mode: 'remote-projected', compressed: true, wireBytes: 128, durationMs: 8 },
      })
      await Promise.resolve()
    })

    expect(ctrl.getSnapshot().activeSession?.streamingTurn).toBeNull()
    expect(ctrl.getSnapshot().activeSession?.items.map(i => i.seq)).toEqual([2, 3])

    // And after loading earlier messages (reaching seq 1, hasMoreBefore=false), a manual refresh keeps hasMoreBefore=false
    await act(async () => { await ctrl.loadEarlierMessages() })
    expect(ctrl.getSnapshot().activeSession?.hasMoreBefore).toBe(false)

    const refreshPromise = ctrl.refreshActiveSession()
    await act(async () => {
      resolveRead?.({
        alias: 'macbook',
        sessionId: 'sess-new-1',
        fileVersion: '201:120',
        unchanged: false,
        items: [
          { seq: 2, time: 1797000002000, kind: 'user', text: 'hello remote' },
          { seq: 3, time: 1797000003000, kind: 'assistant', text: 'hi back' },
        ],
        earliestSeq: 2,
        latestSeq: 3,
        hasMoreBefore: true,
        totalItems: 3,
        running: false,
        transport: { mode: 'remote-projected', compressed: true, wireBytes: 128, durationMs: 8 },
      })
      await refreshPromise
    })
    expect(ctrl.getSnapshot().activeSession?.hasMoreBefore).toBe(false)
  })

  it('operator opening Add Remote Project dialog while sidebar is collapsed lands on HOME, navigates breadcrumbs, reveals hidden folders, and closes with Escape', async () => {
    // Given a collapsed sidebar (no [data-sidebar-scrollport] in DOM) and a remote host returning $HOME and mixed dotfiles
    const api = new FakeRemoteProjectsApi() as FakeRemoteProjectsApi & {
      exec: (alias: string, cmd: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>
      ls: (alias: string, path: string) => Promise<Array<{ name: string; type: 'dir' | 'file'; size: number; mtimeMs: number }>>
    }
    const lsPaths: string[] = []
    api.exec = async () => ({ exitCode: 0, stdout: '/Users/zcl', stderr: '' })
    api.ls = async (_alias, path) => {
      lsPaths.push(path)
      return [
        { name: '.cache', type: 'dir', size: 0, mtimeMs: 0 },
        { name: 'code', type: 'dir', size: 0, mtimeMs: 0 },
        { name: '.ssh', type: 'dir', size: 0, mtimeMs: 0 },
        { name: 'alpha', type: 'dir', size: 0, mtimeMs: 0 },
      ]
    }
    const ctrl = createController(api)

    let unmountMount: () => void = () => undefined
    await act(async () => { unmountMount = mountSidebarRemoteProjects(ctrl, api as unknown as SshApi) })
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    const settle = async (): Promise<void> => {
      await act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve() })
    }
    const folderNames = (root: Element): string[] => [...root.querySelectorAll<HTMLButtonElement>('button')]
      .map(b => b.textContent?.trim() ?? '')
      .filter(name => ['alpha', 'code', '.cache', '.ssh'].includes(name))
    const typePath = async (input: HTMLInputElement, value: string): Promise<void> => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }

    // When opening the dialog from the SSH panel while the sidebar scrollport does not exist
    await act(async () => { ctrl.openAddProjectDialog('macbook') })
    await settle()
    const dialog = document.body.querySelector('[role="dialog"]')!

    // Then it browses the absolute HOME (never '.') and lists visible folders with the current path in the footer
    expect(lsPaths).toEqual(['/Users/zcl'])
    expect(folderNames(dialog)).toEqual(['alpha', 'code'])
    const crumbs = [...dialog.querySelectorAll<HTMLButtonElement>('nav button')]
    expect(crumbs.map(b => b.textContent)).toEqual(['', '/', 'Users', 'zcl'])
    expect(crumbs[crumbs.length - 1]!.getAttribute('aria-current')).toBe('location')
    expect(dialog.querySelector('footer strong')?.textContent).toBe('/Users/zcl')

    // When the operator reveals hidden folders
    await act(async () => { dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click() })
    // Then dotfolders appear after the visible ones
    expect(folderNames(dialog)).toEqual(['alpha', 'code', '.cache', '.ssh'])

    // When the operator jumps to a breadcrumb and then submits a typed home-relative path with Enter
    await act(async () => { crumbs.find(b => b.textContent === 'Users')!.click() })
    await settle()
    const pathInput = dialog.querySelector<HTMLInputElement>('form input')!
    await typePath(pathInput, '~/code')
    await act(async () => { pathInput.form!.requestSubmit() })
    await settle()
    // Then each navigation lists the resolved absolute directory
    expect(lsPaths).toEqual(['/Users/zcl', '/Users', '/Users/zcl/code'])
    expect(dialog.querySelector('footer strong')?.textContent).toBe('/Users/zcl/code')

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()

    await act(async () => { unmountMount() })
  })

  it('operator choosing a folder that is already a project on the device sees the add action blocked with a hint for absolute and HOME-relative paths', async () => {
    // Given a device whose existing project lives at /Users/zcl/code/app
    const api = new FakeRemoteProjectsApi() as FakeRemoteProjectsApi & {
      exec: (alias: string, cmd: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>
      ls: (alias: string, path: string) => Promise<Array<{ name: string; type: 'dir' | 'file'; size: number; mtimeMs: number }>>
    }
    api.exec = async () => ({ exitCode: 0, stdout: '/Users/zcl', stderr: '' })
    api.ls = async () => []
    api.devices[0] = {
      ...api.devices[0]!,
      projects: [{ id: 'ws-app', alias: 'macbook', path: '/Users/zcl/code/app', title: 'app', manual: false, sessions: [] }],
    }
    const ctrl = createController(api)
    let unmountMount: () => void = () => undefined
    await act(async () => { unmountMount = mountSidebarRemoteProjects(ctrl, api as unknown as SshApi) })
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => { ctrl.openAddProjectDialog('macbook') })
    await act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve() })
    const dialog = document.body.querySelector('[role="dialog"]')!
    const confirm = [...dialog.querySelectorAll<HTMLButtonElement>('footer button')].find(b => b.textContent === '添加到聚合')!
    expect(confirm.disabled).toBe(false)

    // When the operator types the existing project path with a trailing slash
    const pathInput = dialog.querySelector<HTMLInputElement>('form input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pathInput, '/Users/zcl/code/app/')
      pathInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // Then the duplicate hint shows and the add action stays disabled
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe('该目录已在此设备的项目列表中')
    expect(confirm.disabled).toBe(true)

    // When the operator writes the same directory as a HOME-relative path without pressing Enter
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pathInput, '~/code/app')
      pathInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // Then the footer resolves it against HOME and the duplicate guard still blocks the add action
    expect(dialog.querySelector('footer strong')?.textContent).toBe('/Users/zcl/code/app')
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe('该目录已在此设备的项目列表中')
    expect(confirm.disabled).toBe(true)

    await act(async () => { ctrl.closeAddProjectDialog() })
    await act(async () => { unmountMount() })
  })

it('operator opening the Hero device menu near the right viewport edge gets a clamped device-only menu, scoped badge count, and disabled send when remote dsh is missing', async () => {
    // Given a 1440px viewport with the Hero trigger near x=1168 and a remote device lacking dsh
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true })

    const api = new FakeRemoteProjectsApi()
    api.devices[0] = {
      ...api.devices[0]!,
      stale: false,
      dshAvailable: false,
      projects: [
        {
          id: 'ws-long',
          alias: 'macbook',
          path: '/tmp/very-long-workspace-root-directory/sub/demo-app',
          title: 'demo-app',
          manual: false,
          sessions: [],
        },
      ],
    }

    const ctrl = createController(api)

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    await act(async () => {
      root.render(
        <div>
          <SidebarDeviceAction wide={true} controller={ctrl}><button type="button">New</button></SidebarDeviceAction>
          <HeroDeviceOption controller={ctrl} />
          <RemoteSessionView controller={ctrl} />
        </div>,
      )
    })

    // When opening the Hero menu anchored at x=1168, switching the sidebar filter to local, and opening a draft session
    const heroBtn = host.querySelector<HTMLButtonElement>('[data-ssh-hero-device]')!
    heroBtn.getBoundingClientRect = () => ({
      left: 1168,
      right: 1244,
      top: 420,
      bottom: 452,
      width: 76,
      height: 32,
      x: 1168,
      y: 420,
      toJSON: () => ({}),
    })
    await act(async () => { heroBtn.click() })
    const heroMenu = document.body.querySelector<HTMLDivElement>('[data-ssh-hero-device-menu]')!
    const menuLeft = Number.parseFloat(heroMenu.style.left)
    const menuWidth = Number.parseFloat(heroMenu.style.width)
    const heroItems = [...heroMenu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]

    const sidebarTrigger = host.querySelector<HTMLButtonElement>('[data-ssh-device-selector]')!
    const badgeInAll = sidebarTrigger.textContent ?? ''
    await act(async () => { ctrl.selectDevice('local') })
    const badgeInLocal = sidebarTrigger.textContent ?? ''

    await act(async () => {
      ctrl.startNewRemoteSession({
        alias: 'macbook',
        projectPath: '/tmp/very-long-workspace-root-directory/sub/demo-app',
        projectTitle: 'demo-app',
      })
      ctrl.setDraftPrompt('test command')
    })
    const sendBtn = host.querySelector<HTMLButtonElement>('[data-ssh-composer-send]')!
    const permBtn = host.querySelector<HTMLButtonElement>('[data-ssh-composer-permission]')!
    const modelBtn = host.querySelector<HTMLButtonElement>('[data-ssh-composer-model]')!
    const composerTextarea = host.querySelector<HTMLTextAreaElement>('textarea')!

    // Then the device-only Hero menu fits inside 1440px, omits project paths, sidebar trigger omits remote-count meta, and Send is disabled without remote dsh
    expect(menuLeft + menuWidth).toBeLessThanOrEqual(1440 - 12)
    expect(heroItems.some(item => item.textContent?.includes('macbook'))).toBe(true)
    expect(heroMenu.textContent).not.toContain('demo-app')
    expect(heroMenu.textContent).not.toContain('/tmp/very-long-workspace-root-directory')
    expect(badgeInAll).toBe('全部设备')
    expect(badgeInAll).not.toContain('+1')
    expect(badgeInLocal).not.toContain('台远程')
    expect(badgeInLocal).toBe('本机')
    expect(sendBtn.disabled).toBe(true)
    expect(permBtn.disabled).toBe(true)
    expect(modelBtn.disabled).toBe(true)
    expect(composerTextarea.disabled).toBe(true)
  })

  it('operator using the native-style remote composer sees Markdown rendering, permission/model/effort popovers, @ files, / commands, and telemetry dock', async () => {
    // Given a remote device with model catalog, a Markdown assistant message, and session telemetry stats
    const api = new FakeRemoteProjectsApi()
    api.devices[0] = {
      ...api.devices[0]!,
      defaultModel: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
      models: [
        {
          provider: 'deepseek-account',
          providerName: 'Ollama Cloud',
          id: 'deepseek-flash',
          name: 'DeepSeek V4.1 Flash',
          contextWindow: 128000,
          reasoningEfforts: ['low', 'medium', 'high', 'max'],
        },
        {
          provider: 'anthropic',
          providerName: 'AnyRouter',
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          contextWindow: 200000,
          reasoningEfforts: ['medium', 'high', 'xhigh'],
        },
      ],
    }
    const { ctrl, host } = await mountRemoteSession(api)

    // When loading remote devices, opening the remote session, receiving Markdown + stats snapshot, interacting with popovers, @ files, and sending
    await act(async () => {
      await ctrl.loadDevices({ syncStale: false })
    })
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
    })
    await act(async () => {
      api.stream.emitOpen()
      api.stream.emitFrame({
        type: 'snapshot',
        page: {
          alias: 'macbook',
          sessionId: 'sess-mac-1',
          cwd: '/Users/zcl/code/app',
          title: 'Optimize build speed',
          model: 'deepseek-flash',
          provider: 'deepseek-account',
          reasoningEffort: 'max',
          permissionMode: 'danger-full-access',
          fileVersion: '200:400',
          unchanged: false,
          items: [
            { seq: 1, time: 1797000001000, kind: 'user', text: 'check boundaries' },
            {
              seq: 2,
              time: 1797000002000,
              kind: 'assistant',
              text: '**发现的边界与问题**\n- `systemInput=false`',
              model: 'deepseek-flash',
            },
          ],
          earliestSeq: 1,
          latestSeq: 2,
          hasMoreBefore: false,
          totalItems: 2,
          running: false,
          stats: {
            turns: 3,
            steps: 66,
            uncachedInputTokens: 100000,
            outputTokens: 50000,
            cacheReadTokens: 9350000,
            cacheWriteTokens: 0,
            lastOutputTokens: 302,
            lastDurationMs: 1000,
            contextTokens: 28000,
            contextWindow: 128000,
          },
          transport: { mode: 'remote-projected', compressed: true, wireBytes: 512, durationMs: 12 },
        },
      })
    })

    const strongEl = host.querySelector('[data-ssh-session-item-kind="assistant"] strong')
    const codeEl = host.querySelector('[data-ssh-session-item-kind="assistant"] code')
    const dockEl = host.querySelector('[data-ssh-composer-dock]')!

    const addBtn = host.querySelector<HTMLButtonElement>('[data-ssh-composer-add]')!
    await act(async () => { addBtn.click() })
    const cmdPopupText = host.querySelector('[data-ssh-composer-popup="commands"]')?.textContent ?? ''

    const textarea = host.querySelector<HTMLTextAreaElement>('textarea')!
    const setTextareaValue = (val: string): void => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, val)
      textarea.setSelectionRange(val.length, val.length)
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    }

    // Verify unmatched slash command displays dedicated commandsEmpty copy (not filesEmpty)
    await act(async () => { setTextareaValue('/zzznoexist') })
    const noCmdText = host.querySelector('[data-ssh-composer-popup="commands"]')?.textContent ?? ''
    await act(async () => { setTextareaValue('') })

    // Verify permission popover dismisses when clicking the textarea, then re-open and pick workspace-write
    const permBtn = host.querySelector<HTMLButtonElement>('[data-ssh-composer-permission]')!
    await act(async () => { permBtn.click() })
    const permMenuRoleBeforeBlur = host.querySelector('[data-ssh-permission-menu]')?.getAttribute('role')
    await act(async () => {
      textarea.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    const permMenuRoleAfterBlur = host.querySelector('[data-ssh-permission-menu]')?.getAttribute('role') ?? null
    await act(async () => { permBtn.click() })
    const permMenu = host.querySelector('[data-ssh-permission-menu]')!
    const permItems = [...permMenu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
    await act(async () => { permItems[0]?.click() })

    const modelBtn = host.querySelector<HTMLButtonElement>('[data-ssh-composer-model]')!
    await act(async () => { modelBtn.click() })
    const modelMenu = host.querySelector('[data-ssh-model-menu]')!
    const geminiBtn = [...modelMenu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
      .find(b => b.textContent?.includes('Gemini 4 Neon'))!
    await act(async () => { geminiBtn.click() })
    await act(async () => { modelBtn.click() })
    const effortBtn = [...host.querySelectorAll<HTMLButtonElement>('[data-ssh-model-menu] button')]
      .find(b => b.textContent === 'High')!
    await act(async () => { effortBtn.click() })

    vi.useFakeTimers()
    try {
      await act(async () => { setTextareaValue('inspect @app') })
      await act(async () => { await vi.advanceTimersByTimeAsync(120) })
    } finally {
      vi.useRealTimers()
    }
    const fileOption = host.querySelector<HTMLButtonElement>('[data-ssh-composer-popup="files"] button[role="option"]')!
    await act(async () => { fileOption.click() })

    const sendBtn = host.querySelector<HTMLButtonElement>('[data-ssh-composer-send]')!
    await act(async () => { sendBtn.click() })
    const sentTurn = api.stream.sent.find(f => f.type === 'send')

    // Then Markdown, telemetry stats, popovers, @ mention insertion, and model/effort/permission forwarding all work
    expect(strongEl?.textContent).toBe('发现的边界与问题')
    expect(codeEl?.textContent).toBe('systemInput=false')
    expect(dockEl.textContent).toContain('302 tok/s')
    expect(dockEl.textContent).toContain('99%')
    expect(dockEl.textContent).toContain('22%')
    expect(cmdPopupText).toContain('/new')
    expect(cmdPopupText).toContain('/terminal')
    expect(noCmdText === '未找到匹配的指令或 Skill' || noCmdText === 'No matching commands or skills').toBe(true)
    expect(permMenuRoleBeforeBlur).toBe('menu')
    expect(permMenuRoleAfterBlur).toBeNull()
    expect(modelBtn.textContent).toContain('Gemini 4 Neon · AnyRouter')
    expect(modelBtn.textContent).toContain('High')
    expect(sentTurn?.type === 'send' && sentTurn.prompt).toBe('inspect @src/app.ts')
    expect(sentTurn?.type === 'send' && sentTurn.permissionMode).toBe('workspace-write')
    expect(sentTurn?.type === 'send' && sentTurn.provider).toBe('anthropic')
    expect(sentTurn?.type === 'send' && sentTurn.model).toBe('gemini-4-neon')
    expect(sentTurn?.type === 'send' && sentTurn.reasoningEffort).toBe('high')
  })

  it('operator viewing remote messages with images sees native thumbnails, lightbox preview, retry on error, and Markdown local-path images', async () => {
    // Given a remote session with an image-only user message, a 2-image user gallery, a Markdown local-path image, and a tool screenshot
    const api = new FakeRemoteProjectsApi()
    const { ctrl, host } = await mountRemoteSession(api)

    // When opening the session and receiving a snapshot containing all image variants
    await act(async () => {
      await ctrl.loadDevices({ syncStale: false })
    })
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Image preview test',
      })
    })
    await act(async () => {
      api.stream.emitOpen()
      api.stream.emitFrame({
        type: 'snapshot',
        page: {
          alias: 'macbook',
          sessionId: 'sess-mac-1',
          cwd: '/Users/zcl/code/app',
          title: 'Image preview test',
          fileVersion: '300:600',
          unchanged: false,
          items: [
            {
              seq: 1,
              time: 1797000001000,
              kind: 'user',
              text: '',
              images: [
                {
                  source: 'attachment',
                  attachmentId: 'sha256:850a58d24cb1f8e691425ba9e5190bd6f51c1003fc4d41ee064fa3407d78dacf',
                  mediaType: 'image/webp',
                  width: 1526,
                  height: 364,
                  name: 'wide-shot.png',
                },
              ],
            },
            {
              seq: 2,
              time: 1797000002000,
              kind: 'user',
              text: 'two shots',
              images: [
                { source: 'attachment', attachmentId: 'sha256:850a58d24cb1f8e691425ba9e5190bd6f51c1003fc4d41ee064fa3407d78dacf', name: 'a.png' },
                { source: 'inline', seq: 2, partIndex: 1, mediaType: 'image/png', name: 'b.png' },
              ],
            },
            {
              seq: 3,
              time: 1797000003000,
              kind: 'assistant',
              text: 'Here is the diagram:\n\n![arch](docs/arch.png)',
              toolCalls: [
                {
                  callId: 'call_cap',
                  name: 'cua_capture',
                  output: 'ok',
                  images: [
                    { source: 'attachment', attachmentId: 'sha256:850a58d24cb1f8e691425ba9e5190bd6f51c1003fc4d41ee064fa3407d78dacf', width: 120, height: 120, name: 'tool.png' },
                  ],
                },
              ],
            },
          ],
          earliestSeq: 1,
          latestSeq: 3,
          hasMoreBefore: false,
          totalItems: 3,
          running: false,
          transport: { mode: 'remote-projected', compressed: true, wireBytes: 420, durationMs: 8 },
        },
      })
    })

    const userRows = [...host.querySelectorAll('[data-ssh-session-item-kind="user"]')]
    const firstUserBubble = userRows[0]?.querySelector('[class*="userBubble"]')
    const firstThumbBtn = userRows[0]!.querySelector<HTMLButtonElement>('[data-ssh-remote-image]')!
    const firstImg = firstThumbBtn.querySelector<HTMLImageElement>('img')!
    const multiTiles = [...(userRows[1]?.querySelectorAll('[data-ssh-remote-image]') ?? [])]
    const mdImg = host.querySelector<HTMLImageElement>('[data-ssh-session-item-kind="assistant"] img[alt="arch"]')!
    const toolImg = host.querySelector<HTMLImageElement>('[data-ssh-session-item-kind="assistant"] [data-ssh-image-gallery] img')!

    // Simulate successful image load and click to open ImageLightbox
    await act(async () => {
      firstImg.dispatchEvent(new Event('load'))
    })
    await act(async () => {
      firstThumbBtn.click()
    })
    const lightboxDialog = document.body.querySelector('[role="dialog"]')

    // Simulate failed load on second gallery first tile and verify retry button appears
    const tileImg = multiTiles[0]!.querySelector<HTMLImageElement>('img')!
    await act(async () => {
      tileImg.dispatchEvent(new Event('error'))
    })
    const retryBtn = userRows[1]?.querySelector<HTMLButtonElement>('[data-ssh-image-error]')

    // Then image-only user message hides text bubble, renders 240x60 singleFit attachment URL, opens ImageLightbox, tiles multi-images, retries errors, and rewrites Markdown local-path images
    expect(firstUserBubble).toBeNull()
    expect(userRows[0]?.textContent ?? '').not.toContain('[image]')
    expect(firstThumbBtn.style.width).toBe('240px')
    expect(firstThumbBtn.style.height).toBe('60px')
    expect(firstImg.getAttribute('src')).toContain('/api/dsh-ssh/projects/image')
    expect(firstImg.getAttribute('src')).toContain('source=attachment')
    expect(multiTiles.length).toBe(2)
    expect(multiTiles[0]?.getAttribute('data-variant')).toBe('tile')
    expect(lightboxDialog?.getAttribute('role')).toBe('dialog')
    expect(retryBtn?.tagName).toBe('BUTTON')
    expect(mdImg.getAttribute('src')).toContain('source=path')
    expect(mdImg.getAttribute('src')).toContain('docs%2Farch.png')
    expect(toolImg.getAttribute('src')).toContain('source=attachment')
  })

  it('operator typing slash in the remote composer sees remote host skills and inserts the selected skill before sending', async () => {
    // Given a remote session view whose host reports one user-invocable skill and one hidden skill
    const api = new FakeRemoteProjectsApi()
    const { ctrl, host } = await mountRemoteSession(api)
    await act(async () => {
      await ctrl.loadDevices({ syncStale: false })
    })
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      await Promise.resolve()
    })
    const textarea = host.querySelector<HTMLTextAreaElement>('textarea')!
    const setTextareaValue = (val: string): void => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, val)
      textarea.setSelectionRange(val.length, val.length)
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    }

    // When typing a slash query and clicking the matching remote skill
    await act(async () => { setTextareaValue('/dep') })
    const skillOption = host.querySelector<HTMLButtonElement>('[data-ssh-composer-skill="deploy"]')
    const hiddenOption = host.querySelector('[data-ssh-composer-skill="hidden-skill"]')
    await act(async () => { skillOption?.click() })
    const draftedValue = textarea.value
    await act(async () => {
      api.stream.emitOpen()
      ctrl.sendPrompt()
    })

    // Then the menu lists the host skill only, inserts /name into the draft, and the turn sends that skill gesture
    expect(skillOption?.textContent).toContain('/deploy')
    expect(skillOption?.textContent).toContain('Deploy to production')
    expect(hiddenOption).toBeNull()
    expect(draftedValue).toBe('/deploy ')
    const sent = api.stream.sent.find(frame => frame.type === 'send')
    expect(sent?.type === 'send' && sent.prompt).toBe('/deploy')
  })

  it('operator pasting an image into the remote composer previews it, allows removal, uploads it, and sends an image-only turn', async () => {
    // Given an open draft remote session with a fake prompt-image upload endpoint
    const api = new FakeRemoteProjectsApi()
    const { ctrl, host } = await mountRemoteSession(api)
    await act(async () => {
      await ctrl.loadDevices({ syncStale: false })
    })
    await act(async () => {
      ctrl.startNewRemoteSession({ alias: 'macbook', projectPath: '/Users/zcl/code/app', projectTitle: 'mac-app' })
      api.stream.emitOpen()
    })
    const textarea = host.querySelector<HTMLTextAreaElement>('textarea')!
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4YWODFTEMLQkAZZlQAVIPr1MAAAAASUVORK5CYII='
    const pngBytes = Uint8Array.from(atob(pngBase64), ch => ch.charCodeAt(0))
    const pasteImage = async (name: string): Promise<void> => {
      const file = new File([pngBytes], name, { type: 'image/png' })
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(paste, 'clipboardData', {
        value: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] },
      })
      await act(async () => {
        textarea.dispatchEvent(paste)
        await vi.waitFor(() => {
          expect(host.querySelectorAll('[data-ssh-composer-image]').length).toBeGreaterThan(0)
        })
      })
    }

    // When pasting, removing, pasting again, and sending with no text
    await pasteImage('first.png')
    expect(host.querySelectorAll('[data-ssh-composer-image]')).toHaveLength(1)
    expect(ctrl.getSnapshot().activeSession?.draftImages).toHaveLength(1)
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-ssh-composer-image-remove]')?.click()
    })
    expect(host.querySelector('[data-ssh-composer-image]')).toBeNull()
    await pasteImage('shot.png')
    const thumb = host.querySelector<HTMLImageElement>('[data-ssh-composer-image] img')
    expect(thumb?.getAttribute('src')).toContain(`data:image/png;base64,${pngBase64}`)
    const sendBtn = host.querySelector<HTMLButtonElement>('[data-ssh-composer-send]')!
    expect(sendBtn.disabled).toBe(false)
    await act(async () => {
      sendBtn.click()
      api.stream.emitOpen()
      await vi.waitFor(() => {
        expect(api.stream.sent.some(frame => frame.type === 'send')).toBe(true)
      })
    })

    // Then the image is uploaded through the host endpoint and the WS send frame references its short id with an empty prompt
    expect(api.uploadedImages).toHaveLength(1)
    expect(api.uploadedImages[0]).toEqual({
      mediaType: 'image/png',
      name: 'shot.png',
      dataBase64: pngBase64,
    })
    const sent = api.stream.sent.find(frame => frame.type === 'send')
    expect(sent?.type === 'send' && sent.prompt).toBe('')
    expect(sent?.type === 'send' && sent.images).toEqual(['pimg-test-1'])
    expect(ctrl.getSnapshot().activeSession?.streamingTurn?.images).toHaveLength(1)
  })

  it('operator sending the first message from a remote draft sees the assigned session synced into the sidebar immediately', async () => {
    // Given an open stream for a new remote draft session and an API recording device syncs
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)
    await act(async () => {
      await ctrl.loadDevices({ syncStale: false })
      ctrl.startNewRemoteSession({ alias: 'macbook', projectPath: '/Users/zcl/code/app', projectTitle: 'mac-app' })
      api.stream.emitOpen()
      ctrl.sendPrompt('hello remote')
    })

    // When the host assigns the new session id through the live turn event
    await act(async () => {
      api.stream.emitFrame({ type: 'turn_started', requestId: 'req-1', runId: 'run-1', alias: 'macbook', cwd: '/Users/zcl/code/app' })
      api.stream.emitFrame({
        type: 'turn_event',
        runId: 'run-1',
        alias: 'macbook',
        sessionId: 'sess-new-1',
        event: { kind: 'session', sessionId: 'sess-new-1' },
      })
      await Promise.resolve()
    })

    // Then the sidebar's device list is force-synced so the running session shows up without waiting for turn completion
    expect(api.syncCalls).toContainEqual({ alias: 'macbook', force: true })
  })

  it('operator explicitly enabling background refresh sees enabled devices refresh on an interval and when the app becomes visible', async () => {
    // Given a loaded controller with one enabled device, opt-in background refresh, and a visibility stub
    vi.useFakeTimers()
    let visibility: DocumentVisibilityState = 'visible'
    const visibilitySpy = vi.spyOn(Document.prototype, 'visibilityState', 'get').mockImplementation(() => visibility) // test-standards-allow: jsdom visibilityState is read-only; the stub drives the visibility refresh branch
    try {
      const api = new FakeRemoteProjectsApi()
      const autoRefresh = new TogglePreference(true)
      const ctrl = createController(api, { autoRefresh })
      await ctrl.ensureLoaded()
      const initialSyncs = api.syncCalls.length

      // When one refresh interval elapses while hidden, then the app becomes visible again
      visibility = 'hidden'
      await vi.advanceTimersByTimeAsync(60_000)
      expect(api.syncCalls.length).toBe(initialSyncs)
      visibility = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
      const afterVisibleSyncs = api.syncCalls.length
      expect(afterVisibleSyncs).toBeGreaterThan(initialSyncs)
      await vi.advanceTimersByTimeAsync(60_000)

      // Then the visible interval keeps refreshing only enabled devices without forcing
      expect(api.syncCalls.length).toBeGreaterThan(afterVisibleSyncs)
      expect(api.syncCalls.every(call => call.force !== true)).toBe(true)
      expect(api.syncCalls.at(-1)?.aliases).toEqual(['macbook'])
    } finally {
      visibilitySpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('operator leaving background refresh off gets no polling until opting in', async () => {
    // Given a loaded controller with an enabled device and the default off preference
    vi.useFakeTimers()
    try {
      const api = new FakeRemoteProjectsApi()
      const autoRefresh = new TogglePreference(false)
      const ctrl = createController(api, { autoRefresh })
      await ctrl.ensureLoaded()
      const initialSyncs = api.syncCalls.length

      // When time passes and the app becomes visible without opting in
      await vi.advanceTimersByTimeAsync(180_000)
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()

      // Then no background sync starts; enabling the live preference starts the timer
      expect(api.syncCalls.length).toBe(initialSyncs)
      autoRefresh.set(true)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(api.syncCalls.length).toBe(initialSyncs + 1)
      autoRefresh.set(false)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(api.syncCalls.length).toBe(initialSyncs + 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('operator with a remembered device and aggregation off does not connect until an explicit refresh or opt-in', async () => {
    // Given a persisted device scope plus an unaggregated device that still has stale projects cached
    const api = new FakeRemoteProjectsApi()
    api.config = { version: 1, devices: [{ alias: 'macbook', enabled: false, pinnedProjects: [] }] }
    api.devices = api.devices.map(device => ({ ...device, enabled: false, status: 'idle', stale: true }))
    globalThis.localStorage.setItem('dsh-ssh:selected-device', 'macbook')
    const ctrl = createController(api, { autoRefresh: new TogglePreference(true) })

    // When the controller loads and the operator changes scope without requesting a sync
    await ctrl.ensureLoaded()
    ctrl.selectDevice('macbook')
    ctrl.selectHeroDevice('macbook')
    await Promise.resolve()

    // Then no remote read occurs merely from selection or visibility
    expect(api.syncCalls).toEqual([])
    expect(ctrl.getSnapshot().devices[0]?.enabled).toBe(false)

    // When the operator explicitly enables sidebar aggregation, the device is synced once
    await ctrl.toggleDeviceEnabled('macbook', true)
    expect(api.syncCalls).toEqual([{ alias: 'macbook', force: true }])
  })

  it('operator cancelling an in-flight sync aborts the transport and returns to a neutral idle state', async () => {
    // Given a project API whose manual sync remains pending until its signal aborts
    const api = new FakeRemoteProjectsApi()
    let signal: AbortSignal | undefined
    api.syncRemoteProjects = (options) => new Promise((_resolve, reject) => {
      signal = options?.signal
      signal?.addEventListener('abort', () => { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) })
    })
    const ctrl = createController(api)
    await ctrl.loadDevices({ syncStale: false })

    // When the operator starts then cancels a manual sync
    const pending = ctrl.syncDevices({ alias: 'macbook', force: true })
    expect(ctrl.getSnapshot().syncingAliases.has('macbook')).toBe(true)
    ctrl.cancelSync('macbook')
    await pending

    // Then the request signal was aborted, the busy state clears, and cancellation is not shown as an error
    expect(signal?.aborted).toBe(true)
    expect(ctrl.getSnapshot().syncingAliases.size).toBe(0)
    expect(ctrl.getSnapshot().deviceError).toBeNull()
  })

  it('operator switching sessions while a prompt image upload is pending does not send the abandoned turn', async () => {
    // Given a remote draft session with a pending prompt image upload
    const api = new FakeRemoteProjectsApi()
    let resolveUpload: (() => void) | undefined
    api.uploadRemotePromptImage = (_params) => new Promise((resolve) => {
      resolveUpload = () => { resolve({ id: 'pimg-pending', mediaType: 'image/png' as const, bytes: 1 }) }
    })
    const ctrl = createController(api)
    await act(async () => {
      await ctrl.loadDevices({ syncStale: false })
      ctrl.startNewRemoteSession({ alias: 'macbook', projectPath: '/Users/zcl/code/app', projectTitle: 'mac-app' })
      ctrl.appendDraftImages([{ mediaType: 'image/png', name: 'shot.png', dataBase64: 'AA==', bytes: 1 }])
      ctrl.sendPrompt('do work')
      api.stream.emitOpen()
    })

    // When the operator opens another remote session before the upload resolves
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      await Promise.resolve()
    })
    await act(async () => {
      resolveUpload?.()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    // Then no send frame is issued for the abandoned draft turn
    expect(api.stream.sent.filter(frame => frame.type === 'send')).toHaveLength(0)
    expect(ctrl.getSnapshot().activeSession?.sessionId).toBe('sess-mac-1')
  })

  it('operator seeing a failed remote turn keeps the typed prompt and pasted images for retry', async () => {
    // Given a remote draft session whose text attempt and image attempt both fail before producing content
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)
    await act(async () => {
      await ctrl.loadDevices({ syncStale: false })
      ctrl.startNewRemoteSession({ alias: 'macbook', projectPath: '/Users/zcl/code/app', projectTitle: 'mac-app' })
      ctrl.sendPrompt('first attempt')
      api.stream.emitOpen()
    })

    // When the host rejects the text turn with an error frame
    await act(async () => {
      api.stream.emitFrame({ type: 'error', requestId: 'req-1', error: 'route rejected' })
      await Promise.resolve()
    })
    expect(ctrl.getSnapshot().activeSession?.draftPrompt).toBe('first attempt')
    expect(ctrl.getSnapshot().activeSession?.streamingTurn).toBeNull()

    // When an image-only attempt fails after the turn starts without any streamed content
    await act(async () => {
      ctrl.setDraftPrompt('')
      ctrl.appendDraftImages([{ mediaType: 'image/png', name: 'shot.png', dataBase64: 'AA==', bytes: 1 }])
      ctrl.sendPrompt('')
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    const lastSend = [...api.stream.sent].reverse().find(frame => frame.type === 'send')
    expect(lastSend?.type === 'send' && lastSend.images).toEqual(['pimg-test-1'])
    await act(async () => {
      api.stream.emitFrame({ type: 'turn_started', requestId: 'req-2', runId: 'run-2', alias: 'macbook', cwd: '/Users/zcl/code/app' })
      api.stream.emitFrame({
        type: 'turn_done',
        requestId: 'req-2',
        runId: 'run-2',
        alias: 'macbook',
        sessionId: 'sess-new-1',
        ok: false,
        error: 'image rejected',
        durationMs: 5,
      })
      await Promise.resolve()
    })
    // Then the failed image attempt restores its draft image for retry
    expect(ctrl.getSnapshot().activeSession?.draftImages.map(image => image.name)).toEqual(['shot.png'])
    expect(ctrl.getSnapshot().activeSession?.streamingTurn).toBeNull()
  })
  it('operator opening an offline remote session sees one read error instead of a duplicate and a false empty state', async () => {
    // Given an existing remote session whose host cannot resolve during the initial watch
    const api = new FakeRemoteProjectsApi()
    const { ctrl, host } = await mountRemoteSession(api)
    await act(async () => {
      await ctrl.loadDevices({ syncStale: false })
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      api.stream.emitOpen()
    })

    // When the initial read fails with the DNS error reported by the remote host
    await act(async () => {
      api.stream.emitFrame({
        type: 'status',
        alias: 'macbook',
        sessionId: 'sess-mac-1',
        state: 'error',
        error: 'getaddrinfo ENOTFOUND zcldeMacBook-Air-2.local',
      })
    })

    // Then the timeline owns the retryable read error and the composer stays quiet
    expect(ctrl.getSnapshot().activeSession?.error).toBe('getaddrinfo ENOTFOUND zcldeMacBook-Air-2.local')
    expect(ctrl.getSnapshot().activeSession?.errorSource).toBe('read')
    expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1)
    expect(host.querySelector('[data-ssh-composer-error]')).toBeNull()
    expect(host.textContent).not.toContain('该会话暂无可显示的消息。')

    // When a later snapshot proves that the remote read has recovered
    await act(async () => {
      api.stream.emitFrame({ type: 'snapshot', page: { ...api.earlierPage, running: false } })
    })

    // Then the stale read error and its retry action clear automatically
    expect(ctrl.getSnapshot().activeSession?.error).toBeNull()
    expect(ctrl.getSnapshot().activeSession?.errorSource).toBeNull()
    expect(host.querySelectorAll('[role="alert"]')).toHaveLength(0)
  })

  it('operator seeing a send failure keeps the composer error visible across background snapshots until dismissed', async () => {
    // Given an open remote session on macbook whose prompt send fails before producing output
    const api = new FakeRemoteProjectsApi()
    const { ctrl, host } = await mountRemoteSession(api)
    await act(async () => {
      await ctrl.loadDevices({ syncStale: false })
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      api.stream.emitOpen()
      await Promise.resolve()
      await Promise.resolve()
      ctrl.setDraftPrompt('还没搞定吗？')
      ctrl.sendPrompt()
      await Promise.resolve()
    })

    // When the turn fails and a background watch snapshot subsequently arrives
    await act(async () => {
      api.stream.emitFrame({
        type: 'turn_started',
        requestId: 'req-1',
        runId: 'run-1',
        alias: 'macbook',
        cwd: '/Users/zcl/code/app',
        sessionId: 'sess-mac-1',
      })
      api.stream.emitFrame({
        type: 'turn_done',
        requestId: 'req-1',
        runId: 'run-1',
        alias: 'macbook',
        sessionId: 'sess-mac-1',
        ok: false,
        error: 'session runs under agent preset liangshen',
        durationMs: 20,
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    // Then the draft returns and the composer error alert is rendered with the failure reason
    expect(ctrl.getSnapshot().activeSession?.draftPrompt).toBe('还没搞定吗？')
    expect(ctrl.getSnapshot().activeSession?.error).toBe('session runs under agent preset liangshen')
    expect(ctrl.getSnapshot().activeSession?.errorSource).toBe('send')
    expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1)
    expect(host.querySelector('[data-ssh-composer-error]')?.textContent).toContain('liangshen')

    // When a background snapshot refreshes the session without operator action
    await act(async () => {
      api.stream.emitFrame({ type: 'snapshot', page: { ...api.earlierPage, running: false } })
      await Promise.resolve()
    })

    // Then the error banner is not wiped by the background refresh
    expect(ctrl.getSnapshot().activeSession?.error).toBe('session runs under agent preset liangshen')
    expect(host.querySelector('[data-ssh-composer-error]')?.textContent).toContain('liangshen')

    // When the operator dismisses the error notice
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-ssh-dismiss-error]')?.click()
    })

    // Then the error state and composer alert clear
    expect(ctrl.getSnapshot().activeSession?.error === null).toBe(true)
    expect(host.querySelector('[data-ssh-composer-error]') === null).toBe(true)
  })

  it('operator selecting a remote skill with an existing draft inserts it without discarding typed text', async () => {
    // Given a remote session with typed prompt text and the command menu open
    const api = new FakeRemoteProjectsApi()
    const { ctrl, host } = await mountRemoteSession(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    const textarea = host.querySelector<HTMLTextAreaElement>('textarea')!
    const typedText = 'summarize the diff'
    await act(async () => {
      ctrl.setDraftPrompt(typedText)
      textarea.focus()
      textarea.setSelectionRange(typedText.length, typedText.length)
    })
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-ssh-composer-add]')?.click()
      await Promise.resolve()
    })

    // When the operator clicks a remote skill in the menu
    const skillOption = host.querySelector<HTMLButtonElement>('[data-ssh-composer-skill="deploy"]')
    await act(async () => { skillOption?.click() })

    // Then the existing text stays and the skill is inserted after it
    expect(ctrl.getSnapshot().activeSession?.draftPrompt).toBe('summarize the diff /deploy ')
  })

  it('operator reopening the slash menu after a failed skill probe sees the recovered remote skills', async () => {
    // Given a remote session whose first skill probe fails
    const api = new FakeRemoteProjectsApi()
    api.skillsFail = true
    const { ctrl, host } = await mountRemoteSession(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    // When the host recovers and the operator opens the command menu
    api.skillsFail = false
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-ssh-composer-add]')?.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    // Then the recovered remote skill is listed in the menu
    expect(host.querySelector('[data-ssh-composer-skill="deploy"]')?.textContent).toContain('/deploy')
    expect(ctrl.getSnapshot().activeSession?.draftPrompt).toBe('')
  })

  it('operator appending images rapidly keeps the draft within the per-prompt total byte cap', async () => {
    // Given a remote draft session with no images
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)
    await act(async () => {
      ctrl.startNewRemoteSession({ alias: 'macbook', projectPath: '/Users/zcl/code/app', projectTitle: 'mac-app' })
    })
    const mb = 1024 * 1024
    const draftImage = (name: string, bytes: number) => ({
      mediaType: 'image/png' as const,
      name,
      dataBase64: 'AA==',
      bytes,
    })

    // When appending images whose combined bytes exceed the 30 MB prompt cap
    await act(async () => {
      ctrl.appendDraftImages([draftImage('a.png', 20 * mb), draftImage('b.png', 20 * mb)])
      ctrl.appendDraftImages([draftImage('c.png', 10 * mb)])
      ctrl.appendDraftImages([draftImage('d.png', 1)])
    })

    // Then only the images that fit the total cap stay in the draft
    expect(ctrl.getSnapshot().activeSession?.draftImages.map(image => image.name)).toEqual(['a.png', 'c.png'])
  })

  it('operator typing while a remote turn runs can queue or steer from the composer', async () => {
    // Given a remote session with a running streaming turn rendered in the composer
    const api = new FakeRemoteProjectsApi()
    const { ctrl, host } = await mountRemoteSession(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      api.stream.emitOpen()
      ctrl.setDraftPrompt('first prompt')
      ctrl.sendPrompt()
    })
    await act(async () => {
      api.stream.emitFrame({
        type: 'turn_started',
        requestId: 'req-1',
        runId: 'run-1',
        alias: 'macbook',
        cwd: '/Users/zcl/code/app',
        sessionId: 'sess-mac-1',
      })
    })

    // When typing a follow-up and pressing plain Enter while the turn runs
    const textarea = host.querySelector<HTMLTextAreaElement>('textarea')!
    expect(textarea.disabled).toBe(false)
    await act(async () => { ctrl.setDraftPrompt('queued follow-up') })
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })

    // Then the follow-up queues locally, the input stays editable, and no second turn is sent yet
    const snap = ctrl.getSnapshot()
    expect(snap.activeSession?.streamingTurn?.requestId).toBe('req-1')
    expect(snap.activeSession?.queuedPrompts.map(item => item.prompt)).toEqual(['queued follow-up'])
    expect(host.querySelector('[data-ssh-queue-dock]')?.textContent).toContain('queued follow-up')
    expect(api.stream.sent.filter(frame => frame.type === 'send')).toHaveLength(1)
    expect(host.querySelector<HTMLTextAreaElement>('textarea')?.disabled).toBe(false)

    // When typing an immediate steer and pressing Cmd/Ctrl+Enter while the turn still runs
    await act(async () => { ctrl.setDraftPrompt('steer now') })
    await act(async () => {
      host.querySelector<HTMLTextAreaElement>('textarea')?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ctrlKey: true }),
      )
    })

    // Then the composer sends an immediate host steer request without replacing the active streaming turn
    const sends = api.stream.sent.filter(frame => frame.type === 'send')
    expect(sends).toHaveLength(2)
    expect(sends[1]).toMatchObject({ requestId: 'req-2', prompt: 'steer now', mode: 'steer', stream: false })
    expect(ctrl.getSnapshot().activeSession?.streamingTurn?.requestId).toBe('req-1')
  })

  it('operator finishing a turn sees the next queued prompt start automatically', async () => {
    // Given a remote session with one streaming turn and one locally queued follow-up
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)
    await act(async () => {
      await ctrl.loadDevices({ syncStale: false })
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      api.stream.emitOpen()
      ctrl.setDraftPrompt('first prompt')
      ctrl.sendPrompt()
    })
    await act(async () => {
      api.stream.emitFrame({
        type: 'turn_started',
        requestId: 'req-1',
        runId: 'run-1',
        alias: 'macbook',
        cwd: '/Users/zcl/code/app',
        sessionId: 'sess-mac-1',
      })
      ctrl.setDraftPrompt('queued follow-up')
      ctrl.sendPrompt()
    })
    expect(ctrl.getSnapshot().activeSession?.queuedPrompts).toHaveLength(1)

    // When the running turn finishes and the durable snapshot reports no active turn
    await act(async () => {
      api.stream.emitFrame({
        type: 'turn_done',
        runId: 'run-1',
        requestId: 'req-1',
        alias: 'macbook',
        sessionId: 'sess-mac-1',
        ok: true,
        durationMs: 120,
      })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    // Then the queued prompt is dispatched as the next remote turn
    const sends = api.stream.sent.filter(frame => frame.type === 'send')
    expect(sends).toHaveLength(2)
    expect(sends[1]).toMatchObject({ requestId: 'req-2', prompt: 'queued follow-up', mode: 'queue', stream: true })
    expect(ctrl.getSnapshot().activeSession?.queuedPrompts).toEqual([])

    // And when the immediate steer request is rejected while another turn runs, queued work is restored
    await act(async () => {
      api.stream.emitFrame({
        type: 'turn_started',
        requestId: 'req-2',
        runId: 'run-2',
        alias: 'macbook',
        cwd: '/Users/zcl/code/app',
        sessionId: 'sess-mac-1',
      })
      ctrl.setDraftPrompt('queued again')
      ctrl.sendPrompt()
      const queuedId = ctrl.getSnapshot().activeSession?.queuedPrompts[0]?.id
      if (queuedId !== undefined) ctrl.steerQueuedPrompt(queuedId)
    })
    await act(async () => {
      api.stream.emitFrame({ type: 'error', requestId: 'req-3', error: 'remote DSH host is not running' })
      await Promise.resolve()
    })
    expect(ctrl.getSnapshot().activeSession?.queuedPrompts.map(item => item.prompt)).toEqual(['queued again'])
  })

  it('operator viewing a remote session sees injected context as a collapsed row and clean tool summaries/inputs', async () => {
    // Given a remote session containing instruction context, one real user prompt, an apply_patch call, and a bash call
    const api = new FakeRemoteProjectsApi()
    api.earlierPage = {
      ...api.earlierPage,
      items: [
        {
          seq: 1,
          time: 1797000001000,
          kind: 'context',
          text: '<system-reminder>\nAdditional instructions\n</system-reminder>',
          context: {
            kind: 'agent-instructions',
            form: 'instructions',
            changes: [
              { action: 'set', path: '.agents/notes/AGENTS.md' },
              { action: 'set', path: '.agents/notes/implemented/AGENTS.md' },
            ],
          },
        },
        { seq: 2, time: 1797000002000, kind: 'user', text: 'real question' },
        {
          seq: 3,
          time: 1797000003000,
          kind: 'assistant',
          text: '',
          toolCalls: [
            {
              callId: 'call-patch',
              name: 'apply_patch',
              arguments: JSON.stringify({
                input: '*** Begin Patch\n*** Update File: /a.ts\n@@\n-old\n+new\n*** Add File: /b.ts\n+x\n*** End Patch',
              }),
              output: 'Done',
            },
          ],
        },
        {
          seq: 4,
          time: 1797000004000,
          kind: 'assistant',
          text: '',
          toolCalls: [
            {
              callId: 'call-bash',
              name: 'bash',
              arguments: JSON.stringify({ description: 'Review changes', command: 'sed -n 1,5p a.ts' }),
              output: 'ok',
            },
          ],
        },
      ],
    }
    const { ctrl, host } = await mountRemoteSession(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      api.stream.emitOpen()
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      api.stream.emitFrame({ type: 'snapshot', page: api.earlierPage })
      await Promise.resolve()
    })

    // Then context stays collapsed as a context-injection row rather than a user bubble
    const contextRow = host.querySelector('[data-ssh-session-item-kind="context"]')
    expect(contextRow?.textContent).toContain('上下文注入')
    expect(contextRow?.textContent).toContain('.agents/notes/AGENTS.md')
    expect(contextRow?.textContent).not.toContain('<system-reminder>')
    expect(host.querySelector('[data-ssh-session-item-kind="user"]')?.textContent).toContain('real question')

    // When the operator expands the context row, the model-facing reminder text is available
    await act(async () => {
      contextRow?.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click()
    })
    expect(contextRow?.textContent).toContain('<system-reminder>')

    // And the apply_patch summary names its files instead of dumping raw JSON
    const groups = [...host.querySelectorAll('[data-ssh-process-group]')]
    const patchGroup = groups[0]!
    expect(patchGroup.textContent).toContain('修改了文件')
    expect(patchGroup.textContent).toContain('/a.ts')
    expect(patchGroup.textContent).toContain('/b.ts')
    expect(patchGroup.textContent).not.toContain('{"input"')
    await act(async () => {
      patchGroup.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click()
    })
    const patchLeaf = patchGroup.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')[1]
    await act(async () => { patchLeaf?.click() })
    expect(patchGroup.querySelector('pre')?.textContent).toContain('*** Update File: /a.ts')
    expect(patchGroup.textContent).not.toContain('{"input"')

    // And the bash call displays the actual command rather than the JSON args envelope
    const bashGroup = groups[1]!
    expect(bashGroup.textContent).toContain('Review changes')
    await act(async () => {
      bashGroup.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click()
    })
    const bashLeaf = bashGroup.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')[1]
    await act(async () => { bashLeaf?.click() })
    expect(bashGroup.querySelector('pre')?.textContent).toBe('sed -n 1,5p a.ts')
    expect(bashGroup.textContent).not.toContain('"description"')
  })

  it('operator viewing a remote session sees subagent and team messages as trigger rows with native titles', async () => {
    // Given a remote session carrying settled subagent notices, an agent relay, and a team message
    const api = new FakeRemoteProjectsApi()
    api.earlierPage = {
      ...api.earlierPage,
      items: [
        {
          seq: 1,
          time: 1797000001000,
          kind: 'trigger',
          sourceKind: 'subagent-settled',
          text: 'Background subagent reviewer failed before it finished.\nSubagent failure (code: PI_AI_ERROR)',
          context: {
            kind: 'subagent-settled',
            form: 'notice',
            summary: 'Background subagent reviewer failed before it finished.',
            stopReason: 'error',
            senderSessionId: 'session-child-9',
          },
        },
        {
          seq: 2,
          time: 1797000002000,
          kind: 'trigger',
          sourceKind: 'agent-message',
          text: 'Agent reviewer sent a message: LGTM',
          context: { kind: 'agent-message', form: 'relay', senderSessionId: 'session-child-9' },
        },
        {
          seq: 3,
          time: 1797000003000,
          kind: 'trigger',
          sourceKind: 'team-message',
          text: 'Agent planner sent a message: start now',
          context: { kind: 'team-message', senderSessionId: 'session-child-10', senderName: 'planner' },
        },
        {
          seq: 4,
          time: 1797000004000,
          kind: 'trigger',
          sourceKind: 'subagent-settled',
          text: 'Background subagent worker finished and will do no further work.',
          context: {
            kind: 'subagent-settled',
            form: 'notice',
            summary: 'Background subagent worker finished and will do no further work.',
            stopReason: 'completed',
            senderSessionId: 'session-child-11',
          },
        },
      ],
    }
    const { ctrl, host } = await mountRemoteSession(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      api.stream.emitOpen()
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      api.stream.emitFrame({ type: 'snapshot', page: api.earlierPage })
      await Promise.resolve()
    })

    // Then subagent and team notices render as trigger rows, not context injections
    const rows = [...host.querySelectorAll('[data-ssh-session-item-kind="trigger"]')]
    expect(rows).toHaveLength(4)
    expect(rows[0]?.textContent).toContain('子智能体执行失败')
    expect(rows[0]?.textContent).toContain('Background subagent reviewer failed before it finished.')
    expect(rows[1]?.textContent).toContain('收到任务消息')
    expect(rows[2]?.textContent).toContain('收到团队消息')
    expect(rows[3]?.textContent).toContain('子智能体已完成任务')
    expect(host.querySelectorAll('[data-ssh-session-item-kind="context"]')).toHaveLength(0)

    // When the operator expands the settle row, the full subagent account is available
    await act(async () => {
      rows[0]?.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click()
    })
    expect(rows[0]?.textContent).toContain('Subagent failure (code: PI_AI_ERROR)')
  })

  it('operator sending a remote turn does not see the optimistic prompt duplicated after the durable message arrives', async () => {
    // Given an open remote session with an empty transcript
    const api = new FakeRemoteProjectsApi()
    const { ctrl, host } = await mountRemoteSession(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      api.stream.emitOpen()
      api.stream.emitFrame({ type: 'snapshot', page: { ...api.earlierPage, items: [], earliestSeq: null, latestSeq: null } })
    })
    await act(async () => {
      ctrl.setDraftPrompt('hello world')
      ctrl.sendPrompt()
    })
    // When the optimistic echo is followed by a durable user message
    expect(host.querySelector('[data-ssh-session-item-kind="user-pending"]')?.textContent).toContain('hello world')
    await act(async () => {
      api.stream.emitFrame({
        type: 'snapshot',
        page: {
          ...api.earlierPage,
          items: [{ seq: 10, time: Date.now(), kind: 'user', turn: 1, text: 'hello world' }],
          earliestSeq: 10,
          latestSeq: 10,
          running: true,
        },
      })
    })
    // Then only the durable user message remains visible
    expect(host.querySelector('[data-ssh-session-item-kind="user-pending"]')).toBeNull()
    const userRows = [...host.querySelectorAll('[data-ssh-session-item-kind="user"]')]
    expect(userRows).toHaveLength(1)
    expect(userRows[0]?.textContent).toContain('hello world')
  })

  it('operator opening remote header info and right sidebar sees environment, files, git, clues, and tasks', async () => {
    // Given a remote session snapshot with turns, todos, stats, and context
    const api = new FakeRemoteProjectsApi()
    const { ctrl, host } = await mountRemoteSession(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      api.stream.emitOpen()
      api.stream.emitFrame({
        type: 'snapshot',
        page: {
          ...api.earlierPage,
          items: [
            { seq: 1, time: 1797000001000, kind: 'context', text: 'AGENTS rules', context: { kind: 'agent-instructions', changes: [{ path: 'AGENTS.md' }] } },
            { seq: 2, time: 1797000002000, kind: 'user', turn: 1, text: 'hello' },
            { seq: 3, time: 1797000003000, kind: 'assistant', turn: 1, text: 'done' },
          ],
          turns: [{ turn: 1, startedAt: 1797000002000, endedAt: 1797000008000, reason: 'completed' }],
          todos: [
            { content: 'Render remote header', status: 'completed' },
            { content: 'Restore right sidebar', status: 'in_progress' },
          ],
          stats: {
            turns: 1, steps: 2, uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 50, cacheWriteTokens: 0,
            contextTokens: 120, contextWindow: 1000,
          },
        },
      })
    })
    // When the operator opens the session panel and right sidebar
    const sessionPanelButton = host.querySelector<HTMLButtonElement>('button[aria-label="会话面板"]')
    expect(sessionPanelButton?.getAttribute('aria-expanded')).toBe('false')
    await act(async () => { sessionPanelButton?.click() })
    const panel = host.querySelector('[data-ssh-session-panel]')
    expect(panel?.textContent).toContain('/Users/zcl/code/app')
    expect(panel?.textContent).toContain('1 轮 2 步')
    const rightbarButton = host.querySelector<HTMLButtonElement>('button[aria-label="打开右侧边栏"]')
    expect(rightbarButton?.getAttribute('aria-pressed')).toBe('false')
    await act(async () => { rightbarButton?.click() })
    // Then the guide exposes every native-equivalent entry and its pages work
    const sidebar = host.querySelector('[data-ssh-right-panel]')
    expect(sidebar?.getAttribute('data-tab')).toBe('guide')
    expect(sidebar?.querySelector('[data-ssh-right-entry="files"]')?.textContent).toContain('文件')
    expect(sidebar?.querySelector('[data-ssh-right-entry="side"]')?.textContent).toContain('侧边对话')
    expect(sidebar?.querySelector('[data-ssh-right-entry="git"]')?.textContent).toContain('Git')
    expect(sidebar?.querySelector('[data-ssh-right-entry="context"]')?.textContent).toContain('线索收集')
    expect(sidebar?.querySelector('[data-ssh-right-entry="tasks"]')?.textContent).toContain('任务管理')

    await act(async () => { sidebar?.querySelector<HTMLButtonElement>('[data-ssh-right-entry="files"]')?.click() })
    await act(async () => { await Promise.resolve() })
    expect(host.querySelector('[data-ssh-right-files]')?.textContent).toContain('src')
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="返回"]')?.click() })
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-ssh-right-entry="git"]')?.click() })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(host.querySelector('[data-ssh-right-git]')?.textContent).toContain('feature/remote-ui')
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-ssh-git-file]')?.click() })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(host.querySelector('[data-ssh-git-diff]')?.textContent).toContain('export const ok = true')
    const diffSpanClasses = Array.from(host.querySelectorAll<HTMLElement>('[data-ssh-git-diff] span')).map(span => span.className)
    expect(diffSpanClasses.length).toBeGreaterThan(0)
    expect(diffSpanClasses.every(name => name.length > 0)).toBe(true)
    expect(new Set(diffSpanClasses).size).toBeGreaterThan(1)
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="返回"]')?.click() })
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-ssh-right-entry="tasks"]')?.click() })
    expect(host.querySelector('[data-ssh-right-tasks]')?.textContent).toContain('Restore right sidebar')
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="返回"]')?.click() })
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-ssh-right-entry="context"]')?.click() })
    expect(host.querySelector('[data-ssh-right-context]')?.textContent).toContain('AGENTS.md')
  })

  it('operator watching a running remote turn sees live tools inside the running process block without a premature usage footer', async () => {
    // Given an open remote session with a running turn that has durable tool calls and live streaming activity
    const api = new FakeRemoteProjectsApi()
    const { ctrl, host } = await mountRemoteSession(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      api.stream.emitOpen()
      ctrl.setDraftPrompt('继续处理')
      ctrl.sendPrompt()
    })
    const startedAt = 1797000010000
    const runningPage: RemoteSessionPage = {
      ...api.earlierPage,
      items: [
        { seq: 1, time: startedAt, kind: 'context', turn: 1, text: 'runtime context', context: { kind: 'runtime-context' } },
        { seq: 2, time: startedAt, kind: 'user', turn: 1, text: '继续处理' },
        {
          seq: 3,
          time: startedAt + 1000,
          kind: 'assistant',
          turn: 1,
          text: '',
          reasoning: 'Find node first',
          usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 800 },
          toolCalls: [{
            callId: 'call-find',
            name: 'bash',
            arguments: JSON.stringify({ description: 'Find node on mini and inspect dsh dirs', command: 'ls' }),
            output: 'ok',
            time: startedAt + 1000,
          }],
        },
      ],
      turns: [{ turn: 1, startedAt }],
      running: true,
      earliestSeq: 1,
      latestSeq: 3,
      totalItems: 3,
    }
    await act(async () => {
      api.stream.emitFrame({
        type: 'turn_started',
        requestId: 'req-1',
        runId: 'run-1',
        alias: 'macbook',
        cwd: '/Users/zcl/code/app',
        sessionId: 'sess-mac-1',
      })
      api.stream.emitFrame({ type: 'snapshot', page: runningPage })
      api.stream.emitFrame({
        type: 'turn_event',
        runId: 'run-1',
        alias: 'macbook',
        event: { kind: 'delta', text: '', reasoning: 'Find node first' },
      })
      api.stream.emitFrame({
        type: 'turn_event',
        runId: 'run-1',
        alias: 'macbook',
        event: { kind: 'delta', text: '', reasoning: 'Also install dsh CLI' },
      })
      api.stream.emitFrame({
        type: 'turn_event',
        runId: 'run-1',
        alias: 'macbook',
        event: {
          kind: 'tool_start',
          callId: 'call-find',
          name: 'bash',
          arguments: JSON.stringify({ description: 'Find node on mini and inspect dsh dirs', command: 'ls' }),
        },
      })
      api.stream.emitFrame({
        type: 'turn_event',
        runId: 'run-1',
        alias: 'macbook',
        event: {
          kind: 'tool_start',
          callId: 'call-live',
          name: 'bash',
          arguments: JSON.stringify({ description: 'Install dsh CLI globally on mini', command: 'npm i -g dsh' }),
        },
      })
      await Promise.resolve()
    })

    // Then the turn renders one expanded running process block that holds both durable and live activity
    const turnProcess = host.querySelector<HTMLElement>('[data-ssh-turn-process]')
    expect(turnProcess?.textContent).toContain('执行中')
    expect(turnProcess?.textContent).toContain('Find node on mini and inspect dsh dirs')
    expect(turnProcess?.textContent).toContain('Install dsh CLI globally on mini')
    const processGroups = [...(turnProcess?.querySelectorAll('[data-ssh-process-group]') ?? [])]
    expect(processGroups).toHaveLength(2)
    expect(processGroups[1]?.textContent).toContain('Also install dsh CLI')
    expect(processGroups[1]?.textContent).not.toContain('Find node on mini')
    expect(processGroups[1]?.textContent).not.toContain('×2')
    expect(host.querySelectorAll('[data-ssh-process-group]')).toHaveLength(2)
    expect(host.querySelector('[data-ssh-session-item-kind="assistant-streaming"] [data-ssh-process-group]')).toBeNull()

    // And the running turn has no completed-turn usage footer before its turn ends
    expect(host.querySelector('[data-ssh-session-footer]')).toBeNull()

    // When the turn finishes and the durable completed snapshot arrives
    const completedPage: RemoteSessionPage = {
      ...runningPage,
      items: [
        ...runningPage.items,
        {
          seq: 4,
          time: startedAt + 5000,
          kind: 'assistant',
          turn: 1,
          text: '安装完成',
          usage: { inputTokens: 500, outputTokens: 20 },
        },
      ],
      turns: [{ turn: 1, startedAt, endedAt: startedAt + 5000, reason: 'completed' }],
      running: false,
      latestSeq: 4,
      totalItems: 4,
    }
    api.readRemoteSession = async () => completedPage
    await act(async () => {
      api.stream.emitFrame({
        type: 'turn_done',
        runId: 'run-1',
        requestId: 'req-1',
        alias: 'macbook',
        sessionId: 'sess-mac-1',
        ok: true,
        durationMs: 5000,
      })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    // Then the turn settles with one footer and the streaming process is gone
    expect(host.querySelector('[data-ssh-session-item-kind="assistant-streaming"]')).toBeNull()
    expect(host.querySelectorAll('[data-ssh-session-footer]')).toHaveLength(1)
    expect(host.querySelector('[data-ssh-session-footer]')?.textContent).toContain('用量')
    expect(host.querySelectorAll('[data-ssh-process-group]')).toHaveLength(1)
  })

  it('operator opening the remote side chat forks a side session on the owning host and renders its transcript', async () => {
    // Given an open remote session with a fake host that can fork side sessions
    const api = new FakeRemoteProjectsApi()
    const streams = [api.stream, new FakeStream()]
    let streamIndex = 0
    api.openRemoteProjectsStream = () => streams[streamIndex++] ?? new FakeStream()
    const { ctrl, host } = await mountRemoteSession(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => {
      ctrl.openRemoteSession({
        alias: 'macbook',
        projectPath: '/Users/zcl/code/app',
        projectTitle: 'mac-app',
        sessionId: 'sess-mac-1',
        sessionTitle: 'Optimize build speed',
      })
      api.stream.emitOpen()
      api.stream.emitFrame({ type: 'snapshot', page: { ...api.earlierPage, items: [{ seq: 1, time: 1797000001000, kind: 'user', text: 'main question' }] } })
    })
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="打开右侧边栏"]')?.click() })
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-ssh-right-entry="side"]')?.click() })
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    // When the side chat entry forks and opens the side session
    expect(api.forkedSide).toEqual([{ alias: 'macbook', sessionId: 'sess-mac-1' }])
    // Then the child controller tracks the forked session and its transcript renders
    expect(ctrl.getSideController()?.getSnapshot().activeSession?.sessionId).toBe('sess-side-1')
    expect(host.querySelector('[data-ssh-side-chat]')?.hasAttribute('data-ssh-side-chat')).toBe(true)
  })

  it('operator hides an auto-discovered project locally, keeps it hidden after reload, and restores it without syncing', async () => {
    // Given an aggregated device whose remote workspace was discovered automatically
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)
    await act(async () => {
      root.render(<ProjectsTab controller={ctrl} />)
      await Promise.resolve()
    })
    const projectButton = (): HTMLButtonElement | undefined => [...container.querySelectorAll('button')]
      .find(button => button.textContent?.includes('mac-app (1)')) as HTMLButtonElement | undefined
    expect(projectButton()?.textContent).toContain('mac-app (1)')

    // When the operator removes the auto-discovered project from the chip
    const removeButton = projectButton()!.parentElement!.querySelectorAll('button')[1]!
    await act(async () => {
      removeButton.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    // Then it disappears, appears in the restore list, and survives a reload without touching the remote host
    expect(projectButton()).toBeUndefined()
    expect(container.textContent).toContain('已隐藏的项目（1）')
    expect(ctrl.getSnapshot().config.devices.find(device => device.alias === 'macbook')?.ignoredProjects?.[0]?.path)
      .toBe('/Users/zcl/code/app')
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    expect(projectButton()).toBeUndefined()
    expect(api.syncCalls).toEqual([])

    // When the operator restores it, the cached project returns and the ignore list becomes empty
    const restoreButton = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('恢复显示'))
    expect(restoreButton?.textContent).toContain('恢复显示')
    await act(async () => {
      restoreButton!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(projectButton()?.textContent).toContain('mac-app (1)')
    expect(container.textContent).not.toContain('已隐藏的项目')
    expect(ctrl.getSnapshot().config.devices.find(device => device.alias === 'macbook')?.ignoredProjects ?? []).toEqual([])
    expect(api.syncCalls).toEqual([])
  })

  it('operator opens the projects aggregation summary from the toolbar help button instead of an inline banner', async () => {
    // Given a project aggregation tab mounted after loading devices
    const api = new FakeRemoteProjectsApi()
    const ctrl = createController(api)
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)
    await act(async () => {
      root.render(<ProjectsTab controller={ctrl} />)
      await Promise.resolve()
    })

    // When the tab renders before the help bubble is opened
    const helpButton = [...container.querySelectorAll<HTMLButtonElement>('button[data-help-hint]')]
      .find(button => button.getAttribute('aria-label') === '? 远程项目')
    if (helpButton === undefined) throw new Error('projects help button missing')

    // Then the summary is absent from inline text and its trigger shares the toolbar with actions
    expect(container.textContent).not.toContain('勾选需要聚合到左侧栏的 SSH 设备')
    expect(container.querySelectorAll('[class*="projectsSummary"]')).toHaveLength(0)
    expect(helpButton.closest('label')).toBeNull()
    const actionsRow = helpButton.closest('[class*="projectsToolbarActions"]')
    expect(actionsRow?.textContent).toContain('添加远程项目')
    expect(actionsRow?.textContent).toContain('刷新远程项目')

    // When the operator clicks the toolbar help button
    await act(async () => { helpButton.click() })

    // Then the aggregation summary appears in the tooltip while staying out of the inline root text
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1)
    expect(document.querySelector('[role="tooltip"]')?.textContent)
      .toContain('勾选需要聚合到左侧栏的 SSH 设备，支持按设备增量拉取项目与实时回传会话内容')
    expect(container.textContent).not.toContain('勾选需要聚合到左侧栏的 SSH 设备')
  })
})
