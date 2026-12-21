// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  RemoteDeviceSnapshot,
  RemoteHarnessCatalog,
  RemoteHarnessLaunchParams,
  RemoteHarnessOptionSet,
  RemoteHarnessOptionsParams,
  RemoteProjectsConfig,
} from '../src/protocol.ts'
import type { RemoteProjectsStreamConnection } from '../src/client/api.ts'
import { RemoteProjectsController, type RemoteProjectsApi, type RemoteProjectsNavigation } from '../src/client/remote-projects/controller.ts'
import {
  HeroRemoteAgentPresetControl,
  HeroRemoteModelControl,
  HeroRemotePermissionControl,
} from '../src/client/remote-projects/HeroRemoteControls.tsx'
import { mountHeroRemoteSubmit } from '../src/client/remote-projects/hero-submit.ts'
import { RemoteSessionDeviceChip } from '../src/client/remote-projects/session-header-device.tsx'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
const controllers: RemoteProjectsController[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close()
  for (const ctrl of controllers.splice(0)) ctrl.dispose()
  for (const root of roots.splice(0)) act(() => { root.unmount() })
  document.body.replaceChildren()
  try { globalThis.localStorage?.clear() } catch { /* storage unavailable */ }
})

function idleStream(): RemoteProjectsStreamConnection {
  return {
    onOpen: undefined,
    onFrame: undefined,
    onClose: undefined,
    send: () => false,
    isOpen: () => false,
    close: () => undefined,
  } as unknown as RemoteProjectsStreamConnection
}

const CATALOG: RemoteHarnessCatalog = {
  available: true,
  adapters: [
    { id: 'claude-code', label: 'Claude Code', defaultCommand: 'claude', protocol: 'claude-stream-json' },
    { id: 'codex', label: 'Codex', defaultCommand: 'codex', protocol: 'codex-app-server' },
    { id: 'antigravity', label: 'Antigravity', defaultCommand: 'agy', protocol: 'acp' },
    { id: 'kimi-code', label: 'Kimi Code', defaultCommand: 'kimi', protocol: 'acp' },
  ],
  profiles: [
    { id: 'claude-magpie', name: 'Claude Magpie', adapter: 'claude-code', adapterLabel: 'Claude Code', model: 'sonnet-4-6' },
  ],
}

function optionSet(model = 'claude-sonnet-4-6'): RemoteHarnessOptionSet {
  return {
    models: [
      { value: model, label: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high'] },
      { value: 'plain-model', label: 'Plain Model', efforts: [] },
    ],
    efforts: ['low', 'medium', 'high'],
    modes: [{ value: 'default', label: 'Default' }, { value: 'plan', label: 'Plan' }],
    currentModel: model,
  }
}

class FakeApi implements RemoteProjectsApi {
  devices: RemoteDeviceSnapshot[] = [{
    alias: 'macbook',
    host: '192.168.1.20',
    user: 'zcl',
    port: 22,
    enabled: true,
    status: 'online',
    dshAvailable: true,
    stale: false,
    models: [{ provider: 'dsh-prov', id: 'dsh-model', name: 'DSH Model' }],
    agentPresets: [
      { id: 'remote-preset', name: 'Remote Preset', isDefault: true },
      { id: 'standard', name: '标准模式' },
    ],
    projects: [],
    ungroupedSessions: [],
  } as unknown as RemoteDeviceSnapshot]
  config: RemoteProjectsConfig = { version: 1, devices: [{ alias: 'macbook', enabled: true, pinnedProjects: [] }] }
  catalogResult: RemoteHarnessCatalog = CATALOG
  optionsResult: RemoteHarnessOptionSet = optionSet()
  optionsImpl: ((params: RemoteHarnessOptionsParams) => Promise<RemoteHarnessOptionSet>) | undefined
  launchImpl: ((params: RemoteHarnessLaunchParams) => Promise<{ sessionId: string }>) | undefined
  catalogCalls = 0
  optionsCalls: RemoteHarnessOptionsParams[] = []
  launchCalls: RemoteHarnessLaunchParams[] = []

  async listRemoteProjects() { return { devices: this.devices, config: this.config } }
  async syncRemoteProjects() { return { devices: this.devices } }
  async patchRemoteDeviceConfig(): Promise<never> { throw new Error('unused') }
  async addRemotePinnedProject(): Promise<never> { throw new Error('unused') }
  async removeRemotePinnedProject(): Promise<never> { throw new Error('unused') }
  async readRemoteSession(): Promise<never> { throw new Error('unused') }
  async listRemoteHarnessCatalog(): Promise<RemoteHarnessCatalog> {
    this.catalogCalls += 1
    return this.catalogResult
  }
  async getRemoteHarnessOptions(params: RemoteHarnessOptionsParams): Promise<RemoteHarnessOptionSet> {
    this.optionsCalls.push(params)
    if (this.optionsImpl !== undefined) return await this.optionsImpl(params)
    return this.optionsResult
  }
  async launchRemoteHarness(params: RemoteHarnessLaunchParams): Promise<{ sessionId: string }> {
    this.launchCalls.push(params)
    if (this.launchImpl !== undefined) return await this.launchImpl(params)
    return { sessionId: 'session-harness-ui-1' }
  }
  openRemoteProjectsStream(): RemoteProjectsStreamConnection { return idleStream() }
}

interface TestNavigation extends RemoteProjectsNavigation {
  opened: string[]
  ensured: string[]
  nextOpen(): Promise<string>
}

function createHarnessController(api = new FakeApi()): { api: FakeApi; ctrl: RemoteProjectsController; nav: TestNavigation } {
  const openWaiters: Array<(id: string) => void> = []
  const nav: TestNavigation = {
    opened: [],
    ensured: [],
    selectPanel: () => undefined,
    openSshPanel: () => undefined,
    openNativeSession: (sessionId: string) => {
      nav.opened.push(sessionId)
      for (const resolve of openWaiters.splice(0)) resolve(sessionId)
    },
    ensureSessionListed: async (sessionId: string) => { nav.ensured.push(sessionId) },
    nextOpen: () => new Promise<string>(resolve => openWaiters.push(resolve)),
  }
  const ctrl = new RemoteProjectsController(api, nav)
  controllers.push(ctrl)
  return { api, ctrl, nav }
}

async function prepareRemoteHero(api = new FakeApi()) {
  const bundle = createHarnessController(api)
  await bundle.ctrl.loadDevices({ syncStale: false })
  bundle.ctrl.selectHeroDevice('macbook')
  bundle.ctrl.selectHeroWorkspace({ alias: 'macbook', projectPath: '/Users/zcl/code/app', projectTitle: 'mac-app' })
  await bundle.ctrl.refreshHeroHarnessCatalog(true)
  return bundle
}

function selectClaude(ctrl: RemoteProjectsController): void {
  ctrl.selectHeroHarness({
    key: 'adapter:claude-code',
    source: { kind: 'adapter', adapter: 'claude-code' },
    label: 'Claude Code',
    adapter: 'claude-code',
  })
}

async function mountNode(node: React.ReactElement): Promise<HTMLDivElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  roots.push(root)
  await act(async () => { root.render(node) })
  return host
}

describe('remote hero CLI Harness integration', () => {
  it('operator switching between DSH presets and Harness keeps DSH choices intact and probes remote harness options', async () => {
    // Given a remote hero with a chosen DSH model and preset
    const { api, ctrl } = await prepareRemoteHero()
    ctrl.selectHeroModel({ provider: 'dsh-prov', model: 'dsh-model', reasoningEffort: 'medium' })
    ctrl.selectHeroAgentPreset('second-keep')
    // When choosing a Harness, adjusting its pins and returning to a DSH preset
    selectClaude(ctrl)
    await ctrl.refreshHeroHarnessOptions()
    ctrl.selectHeroHarnessModel({ model: 'claude-sonnet-4-6', reasoningEffort: 'high' })
    await ctrl.refreshHeroHarnessOptions()
    ctrl.selectHeroHarnessPermissions('manual')
    // Then Harness pins apply and returning to DSH restores the earlier DSH model
    expect(ctrl.getSnapshot().heroHarness?.label).toBe('Claude Code')
    expect(api.optionsCalls.at(-1)).toMatchObject({
      alias: 'macbook',
      cwd: '/Users/zcl/code/app',
      source: { kind: 'adapter', adapter: 'claude-code' },
    })
    expect(ctrl.getSnapshot().heroHarnessPermissions).toBe('manual')
    ctrl.selectHeroAgentPreset('standard')
    expect(ctrl.getSnapshot().heroHarness).toBeNull()
    expect(ctrl.getSnapshot().heroAgentPreset).toBe('standard')
    expect(ctrl.getSnapshot().heroModel).toEqual({ provider: 'dsh-prov', model: 'dsh-model', reasoningEffort: 'medium' })
  })

  it('operator launching a Harness prompt opens the native mirror session without registering it as a dsh-ssh mirror', async () => {
    // Given a remote hero with Harness selected and pinned
    const { api, ctrl, nav } = await prepareRemoteHero()
    selectClaude(ctrl)
    ctrl.selectHeroHarnessModel({ model: 'claude-sonnet-4-6', reasoningEffort: 'high' })
    ctrl.selectHeroHarnessPermissions('auto')
    const cleared = vi.fn()
    // When sending the prompt
    await ctrl.sendHeroRemotePrompt('帮我实现远程任务', [], cleared)
    // Then launchRemoteHarness receives the SSH target and native session opens cleanly
    expect(api.launchCalls).toHaveLength(1)
    expect(api.launchCalls[0]).toMatchObject({
      alias: 'macbook',
      cwd: '/Users/zcl/code/app',
      source: { kind: 'adapter', adapter: 'claude-code' },
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'high',
      permissions: 'auto',
      firstMessage: '帮我实现远程任务',
    })
    expect(cleared).toHaveBeenCalledTimes(1)
    expect(nav.ensured).toEqual(['session-harness-ui-1'])
    expect(nav.opened).toEqual(['session-harness-ui-1'])
    expect(ctrl.getSnapshot().mirrorSessionIds.has('session-harness-ui-1')).toBe(false)
    expect(ctrl.harnessDeviceForSession('session-harness-ui-1')).toEqual({ alias: 'macbook', projectPath: '/Users/zcl/code/app' })
  })

  it('operator keeping the hero draft when launch fails, rejecting images, and preventing double submit', async () => {
    // Given a Harness hero whose launch first rejects, and then blocks on a deferred promise
    const { api, ctrl } = await prepareRemoteHero()
    selectClaude(ctrl)
    api.launchImpl = async () => { throw new Error('remote claude not found') }
    const onSubmitted = vi.fn()
    // When a prompt fails and an image is rejected
    await ctrl.sendHeroRemotePrompt('保留我', [], onSubmitted)
    ctrl.rejectHeroHarnessImages()
    // Then draft callbacks never fire and error text surfaces
    expect(onSubmitted).toHaveBeenCalledTimes(0)
    expect(ctrl.getSnapshot().heroHarnessError).toContain('图片')

    let release: ((value: { sessionId: string }) => void) | undefined
    api.launchImpl = () => new Promise(resolve => { release = resolve })
    // When two concurrent sends arrive while one is in flight
    const first = ctrl.sendHeroRemotePrompt('第一条', [], onSubmitted)
    const afterFirst = api.launchCalls.length
    void ctrl.sendHeroRemotePrompt('第二条', [], onSubmitted)
    const afterDuplicate = api.launchCalls.length
    release?.({ sessionId: 'session-deferred' })
    await first
    // Then the concurrent duplicate never reached the API and launching flag resets on completion
    expect(afterFirst).toBe(2)
    expect(afterDuplicate).toBe(afterFirst)
    expect(api.launchCalls.at(-1)?.firstMessage).toBe('第一条')
    expect(ctrl.getSnapshot().heroHarnessLaunching).toBe(false)
  })

  it('operator racing two harness options probes only applies the latest selection', async () => {
    // Given a deferred first probe and a fast second probe
    const { api, ctrl } = await prepareRemoteHero()
    let releaseFirst: ((value: RemoteHarnessOptionSet) => void) | undefined
    api.optionsImpl = (params) => {
      if (params.source.kind === 'adapter' && params.source.adapter === 'claude-code') {
        return new Promise(resolve => { releaseFirst = resolve })
      }
      return Promise.resolve(optionSet('codex-model'))
    }
    // When Claude starts probing and Codex is selected before Claude resolves
    selectClaude(ctrl)
    const firstProbe = ctrl.refreshHeroHarnessOptions()
    ctrl.selectHeroHarness({ key: 'adapter:codex', source: { kind: 'adapter', adapter: 'codex' }, label: 'Codex', adapter: 'codex' })
    await ctrl.refreshHeroHarnessOptions()
    releaseFirst?.(optionSet('stale-claude-model'))
    await firstProbe
    // Then only Codex options remain in the snapshot
    expect(ctrl.getSnapshot().heroHarness?.label).toBe('Codex')
    expect(ctrl.getSnapshot().heroHarnessOptions?.models[0]?.value).toBe('codex-model')
    expect(ctrl.getSnapshot().heroHarnessOptionsLoading).toBe(false)
  })

  it('operator using the preset menu sees DSH presets plus adapters and profiles and can switch both ways', async () => {
    // Given a mounted preset control with a Harness catalog
    const { ctrl } = await prepareRemoteHero()
    const host = await mountNode(<HeroRemoteAgentPresetControl controller={ctrl} />)
    const trigger = host.querySelector<HTMLButtonElement>('[data-ssh-hero-preset]')!
    // When opening the menu and picking Claude Code
    await act(async () => { trigger.click() })
    const items = [...document.body.querySelectorAll('[data-ssh-hero-harness-item]')].map(el => el.getAttribute('data-ssh-hero-harness-item'))
    const claudeRow = document.body.querySelector('[data-ssh-hero-harness-item="adapter:claude-code"]')?.closest('button')
    expect(claudeRow).toBeInstanceOf(HTMLButtonElement)
    await act(async () => { claudeRow!.click() })
    // Then Harness appears on the trigger and items list held all adapters plus saved profiles
    expect(items).toEqual(['adapter:claude-code', 'adapter:codex', 'adapter:antigravity', 'adapter:kimi-code', 'profile:claude-magpie'])
    expect(ctrl.getSnapshot().heroHarness?.label).toBe('Claude Code')
    expect(host.querySelector('[data-ssh-hero-preset]')?.textContent).toContain('Claude Code')
    // When reopening and picking DSH Standard preset, DSH mode is restored
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-ssh-hero-preset]')!.click() })
    const standardButton = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menu"] button')].find(b => b.textContent?.includes('标准模式'))!
    await act(async () => { standardButton.click() })
    expect(ctrl.getSnapshot().heroHarness).toBeNull()
    expect(ctrl.getSnapshot().heroAgentPreset).toBe('standard')
  })

  it('operator switching a Harness model, effort and permission sees them reflected in the remote hero controls', async () => {
    // Given a Harness hero with preloaded options
    const { ctrl } = await prepareRemoteHero()
    selectClaude(ctrl)
    await ctrl.refreshHeroHarnessOptions()
    const host = await mountNode(<>
      <HeroRemoteModelControl controller={ctrl} />
      <HeroRemotePermissionControl controller={ctrl} />
    </>)
    const modelTrigger = host.querySelector<HTMLButtonElement>('[data-ssh-hero-harness-model]')!
    // When opening model menu and choosing another model
    expect(modelTrigger.textContent).toContain('Claude Sonnet 4.6')
    await act(async () => { modelTrigger.click() })
    const modelMenu = document.body.querySelector('[data-ssh-hero-harness-model-menu]')!
    expect(modelMenu.textContent).toContain('会话模式')
    const plainRow = [...modelMenu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')].find(b => b.textContent?.includes('Plain Model'))!
    await act(async () => { plainRow.click() })
    // Then the trigger label updates to the chosen model
    expect(ctrl.getSnapshot().heroHarnessModel).toBe('plain-model')

    // When toggling permission to manual approval, trigger label follows
    const permTrigger = host.querySelector<HTMLButtonElement>('[data-ssh-hero-harness-permission]')!
    await act(async () => { permTrigger.click() })
    const manualRow = [...document.body.querySelectorAll<HTMLButtonElement>('[data-ssh-hero-harness-permission-menu] button[role="menuitemradio"]')].find(b => b.textContent?.includes('手动审批'))!
    await act(async () => { manualRow.click() })
    expect(ctrl.getSnapshot().heroHarnessPermissions).toBe('manual')
    expect(permTrigger.textContent).toContain('手动审批')

    // When an error occurs, it renders in a dismissible alert above the permission control
    act(() => { ctrl.rejectHeroHarnessImages() })
    const alertBox = host.querySelector('[data-ssh-hero-harness-error]')!
    expect(alertBox.textContent).toContain('图片')
    await act(async () => { alertBox.querySelector<HTMLButtonElement>('button')!.click() })
    expect(host.querySelector('[data-ssh-hero-harness-error]')).toBeNull()
  })

  it('operator pressing Enter on a Harness hero submits through launchRemoteHarness and clears only after success', async () => {
    // Given a mounted Hero composer DOM with Harness selected and a text draft
    const { api, ctrl, nav } = await prepareRemoteHero()
    selectClaude(ctrl)
    await ctrl.refreshHeroHarnessOptions()
    const content = document.createElement('div')
    content.setAttribute('data-conversation-content', '')
    content.setAttribute('data-content-phase', 'hero')
    const card = document.createElement('div')
    card.setAttribute('data-composer-card', '')
    const input = document.createElement('div')
    input.setAttribute('data-composer-input', '')
    input.textContent = '在远端跑这个需求'
    card.appendChild(input)
    content.appendChild(card)
    document.body.appendChild(content)
    const unmount = mountHeroRemoteSubmit(ctrl)
    cleanups.push(unmount)

    // When pressing Enter and the launch completes
    const opened = nav.nextOpen()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await act(async () => { await opened })
    // Then launchRemoteHarness received the prompt and the draft cleared on success
    expect(api.launchCalls).toHaveLength(1)
    expect(api.launchCalls[0]?.firstMessage).toBe('在远端跑这个需求')
    expect(input.textContent).toBe('')

    // When an attachment image is present on the next Enter, submission is refused synchronously and text stays
    input.textContent = '附带图片的需求'
    const thumb = document.createElement('button')
    thumb.className = 'composer_thumbnail'
    const img = document.createElement('img')
    img.src = 'data:image/png;base64,AAAA'
    thumb.appendChild(img)
    card.appendChild(thumb)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(api.launchCalls).toHaveLength(1)
    expect(input.textContent).toBe('附带图片的需求')
    expect(ctrl.getSnapshot().heroHarnessError).toContain('图片')
  })

  it('operator seeing a launched Harness session header renders the owning device chip', async () => {
    // Given a launched Harness session recorded on macbook
    const { ctrl } = await prepareRemoteHero()
    selectClaude(ctrl)
    await ctrl.sendHeroRemotePrompt('hi', [])
    // When mounting the header device chip for that session
    const host = await mountNode(<RemoteSessionDeviceChip sessionId="session-harness-ui-1" controller={ctrl} />)
    // Then the chip names macbook
    expect(host.querySelector('[data-ssh-session-device-chip="macbook"]')?.textContent).toContain('macbook')
  })


  it('operator switching back to a DSH preset while a harness launch is pending suppresses stale navigation and draft clearing', async () => {
    // Given an in-flight deferred harness launch on the remote hero
    const { api, ctrl, nav } = await prepareRemoteHero()
    selectClaude(ctrl)
    let release: ((value: { sessionId: string }) => void) | undefined
    api.launchImpl = () => new Promise(resolve => { release = resolve })
    const onSubmitted = vi.fn()

    // When the operator switches to a DSH preset before the launch settles, then the late launch resolves
    const pending = ctrl.sendHeroRemotePrompt('第一条', [], onSubmitted)
    ctrl.selectHeroAgentPreset('standard')
    release?.({ sessionId: 'session-stale-preset' })
    await pending

    // Then stale completion does not call onSubmitted, navigate, or overwrite the preset choice
    expect(onSubmitted).toHaveBeenCalledTimes(0)
    expect(nav.opened).toEqual([])
    expect(ctrl.getSnapshot().heroAgentPreset).toBe('standard')
    expect(ctrl.getSnapshot().heroHarness).toBeNull()
    expect(ctrl.getSnapshot().heroHarnessLaunching).toBe(false)
    expect(ctrl.harnessDeviceForSession('session-stale-preset')).toEqual({ alias: 'macbook', projectPath: '/Users/zcl/code/app' })
  })

  it('operator switching device during an in-flight harness launch blocks overlapping launches and keeps the new harness selection', async () => {
    // Given a second remote device available alongside macbook
    const api = new FakeApi()
    api.devices.push({ ...api.devices[0]!, alias: 'linuxbox', projects: [] })
    const { ctrl, nav } = await prepareRemoteHero(api)
    selectClaude(ctrl)
    let release: ((value: { sessionId: string }) => void) | undefined
    api.launchImpl = () => new Promise(resolve => { release = resolve })
    const onSubmitted = vi.fn()

    // When launching on macbook, switching device to linuxbox, and trying a second launch before the first settles
    const firstLaunch = ctrl.sendHeroRemotePrompt('发往mac', [], onSubmitted)
    ctrl.selectHeroDevice('linuxbox')
    const launchingDuringSwitch = ctrl.getSnapshot().heroHarnessLaunching
    ctrl.selectHeroWorkspace({ alias: 'linuxbox', projectPath: '/srv/linux', projectTitle: 'linux-proj' })
    selectClaude(ctrl)
    await ctrl.refreshHeroHarnessOptions()
    await ctrl.sendHeroRemotePrompt('发往linux', [])
    const launchCountBeforeRelease = api.launchCalls.length

    // And the first launch resolves late
    release?.({ sessionId: 'session-stale-device' })
    await firstLaunch

    // Then only one launch was ever started, new harness selection survives, and stale result never navigates
    expect(launchingDuringSwitch).toBe(true)
    expect(launchCountBeforeRelease).toBe(1)
    expect(api.launchCalls).toHaveLength(1)
    expect(onSubmitted).toHaveBeenCalledTimes(0)
    expect(nav.opened).toEqual([])
    expect(ctrl.getSnapshot().heroHarness?.label).toBe('Claude Code')
    expect(ctrl.getSnapshot().heroWorkspace?.alias).toBe('linuxbox')
    expect(ctrl.getSnapshot().heroHarnessLaunching).toBe(false)
  })

  it('operator typing new text while a harness launch is in flight keeps the newly typed draft on completion', async () => {
    // Given a mounted Hero composer with deferred launch and text typed after submission
    const { api, ctrl, nav } = await prepareRemoteHero()
    selectClaude(ctrl)
    let release: ((value: { sessionId: string }) => void) | undefined
    api.launchImpl = () => new Promise(resolve => { release = resolve })
    const content = document.createElement('div')
    content.setAttribute('data-conversation-content', '')
    content.setAttribute('data-content-phase', 'hero')
    const card = document.createElement('div')
    card.setAttribute('data-composer-card', '')
    const input = document.createElement('div')
    input.setAttribute('data-composer-input', '')
    input.textContent = '原始草稿'
    card.appendChild(input)
    content.appendChild(card)
    document.body.appendChild(content)
    cleanups.push(mountHeroRemoteSubmit(ctrl))

    // When submitting, typing more text before launch resolves, and then launch completes
    const opened = nav.nextOpen()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    const duringLaunch = input.textContent
    input.textContent = '原始草稿加上用户继续输入'
    release?.({ sessionId: 'session-typed-after' })
    await act(async () => { await opened })

    // Then draft was intact during launch and newer typed text is never wiped
    expect(duringLaunch).toBe('原始草稿')
    expect(input.textContent).toBe('原始草稿加上用户继续输入')
    expect(api.launchCalls[0]?.firstMessage).toBe('原始草稿')
  })

  it('operator reselecting the same harness while a superseded probe is still pending starts a fresh probe and applies its result', async () => {
    // Given a first probe left pending after switching away and back to the same harness
    const { api, ctrl } = await prepareRemoteHero()
    let releaseFirst: ((value: RemoteHarnessOptionSet) => void) | undefined
    let probeCount = 0
    api.optionsImpl = () => {
      probeCount += 1
      if (probeCount === 1) return new Promise(resolve => { releaseFirst = resolve })
      return Promise.resolve(optionSet('fresh-model'))
    }

    // When selecting Claude, switching to DSH preset, and immediately selecting Claude again before probe one settles
    selectClaude(ctrl)
    const staleProbe = ctrl.refreshHeroHarnessOptions()
    ctrl.selectHeroAgentPreset('standard')
    selectClaude(ctrl)
    await ctrl.refreshHeroHarnessOptions()
    const countBeforeStaleResolves = probeCount
    releaseFirst?.(optionSet('stale-model'))
    await staleProbe

    // Then a fresh probe was issued and its result wins over the late stale response
    expect(countBeforeStaleResolves).toBe(2)
    expect(ctrl.getSnapshot().heroHarnessOptions?.models[0]?.value).toBe('fresh-model')
    expect(ctrl.getSnapshot().heroHarnessOptionsLoading).toBe(false)
    expect(ctrl.getSnapshot().heroHarnessOptionsError).toBeNull()
  })

  it('operator selecting a non-reasoning model renders no effort pills and never sends reasoningEffort on launch', async () => {
    // Given a Harness hero whose model list includes a model declaring efforts: []
    const { api, ctrl } = await prepareRemoteHero()
    selectClaude(ctrl)
    await ctrl.refreshHeroHarnessOptions()
    const host = await mountNode(<HeroRemoteModelControl controller={ctrl} />)

    // When selecting Plain Model (efforts: []) and setting a stale effort value programmatically before launch
    const modelTrigger = host.querySelector<HTMLButtonElement>('[data-ssh-hero-harness-model]')!
    await act(async () => { modelTrigger.click() })
    const plainRow = [...document.body.querySelectorAll<HTMLButtonElement>('[data-ssh-hero-harness-model-menu] button[role="menuitemradio"]')]
      .find(button => button.textContent?.includes('Plain Model'))!
    await act(async () => { plainRow.click() })
    await act(async () => {
      modelTrigger.click()
      await ctrl.refreshHeroHarnessOptions()
    })
    const menu = document.body.querySelector('[data-ssh-hero-harness-model-menu]')!
    const effortButtons = menu.querySelectorAll('button[aria-pressed]').length
    await act(async () => {
      ctrl.selectHeroHarnessModel({ model: 'plain-model', reasoningEffort: 'max' })
      await ctrl.refreshHeroHarnessOptions()
    })
    await ctrl.sendHeroRemotePrompt('非推理模型任务', [])

    // Then no effort pills or effort section render and launch omits reasoningEffort despite stale effort state
    expect(effortButtons).toBe(0)
    expect(menu.textContent).not.toContain('推理强度')
    expect(api.launchCalls).toHaveLength(1)
    expect(api.launchCalls[0]?.model).toBe('plain-model')
    expect('reasoningEffort' in api.launchCalls[0]!).toBe(false)
  })

  it('operator passing a blank prompt programmatically in harness mode returns without setting an image error', async () => {
    // Given a harness-selected remote hero
    const { api, ctrl } = await prepareRemoteHero()
    selectClaude(ctrl)

    // When sending a whitespace-only prompt directly
    await ctrl.sendHeroRemotePrompt('   ', [])

    // Then no launch runs and no image-only error banner is set
    expect(api.launchCalls).toHaveLength(0)
    expect(ctrl.getSnapshot().heroHarnessError).toBeNull()
  })


  it('operator keeping the default unpinned model for Claude-style probes sees probed effort pills and can pin only effort', async () => {
    // Given Claude-like probe options without currentModel and with a non-empty top-level efforts list
    const { api, ctrl } = await prepareRemoteHero()
    api.optionsImpl = async () => ({
      models: [
        { value: 'sonnet-default', label: 'Default (recommended)', efforts: ['low', 'medium', 'high'] },
        { value: 'opus-model', label: 'Opus', efforts: ['low', 'medium', 'high', 'max'] },
      ],
      efforts: ['low', 'medium', 'high', 'max'],
      modes: [],
    })
    selectClaude(ctrl)
    await ctrl.refreshHeroHarnessOptions()
    const host = await mountNode(<HeroRemoteModelControl controller={ctrl} />)

    // When opening the model dropdown on the unpinned default model and clicking the High effort pill
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-ssh-hero-harness-model]')!.click() })
    const menu = document.body.querySelector('[data-ssh-hero-harness-model-menu]')!
    const highPill = [...menu.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')]
      .find(button => button.textContent === 'High')!
    expect(highPill).toBeInstanceOf(HTMLButtonElement)
    await act(async () => { highPill.click() })
    await ctrl.sendHeroRemotePrompt('只钉推理档位', [])

    // Then effort pills render from probed options and launch sends reasoningEffort while model stays unpinned
    expect(menu.textContent).toContain('推理强度')
    expect(ctrl.getSnapshot().heroHarnessModel).toBeNull()
    expect(api.launchCalls).toHaveLength(1)
    expect(api.launchCalls[0]?.reasoningEffort).toBe('high')
    expect('model' in api.launchCalls[0]!).toBe(false)
  })
})
