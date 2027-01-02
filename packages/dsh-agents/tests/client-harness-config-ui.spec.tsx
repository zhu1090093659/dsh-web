// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { HarnessForm } from '../src/client/HarnessForm.tsx'
import { AgentsPage } from '../src/client/AgentsPage.tsx'
import { AgentModelMenuPane, MirrorModelLabel } from '../src/client/model-menu.tsx'
import { createAgentTargetStore, createMirrorBridge } from '../src/client/native-mirror.ts'
import { createMentionStateCache } from '../src/client/agent-mention.ts'
import { createSessionFaces } from '../src/client/session-faces.ts'
import { t } from '../src/client/locales.ts'
import type { HarnessOptionSet, HarnessProfile, HarnessProfileDraft, NativeMirrorStatusView } from '../src/protocol.ts'
import { fakeTransport, harnessAdapterOf, harnessOf, memberOf, stateOf, teamOf } from './agents-fixtures.ts'
import { buttonByText, click, flush, mount, selectOption, typeInto, unmount, unmountAll } from './render.tsx'

afterEach(() => { unmountAll() })

function must<T extends Element = Element>(container: ParentNode, selector: string): T {
  const found = container.querySelector(selector)
  if (found === null) throw new Error('no element matching ' + selector)
  return found as T
}

function emptyOptions(patch: Partial<HarnessOptionSet> = {}): HarnessOptionSet {
  return { models: [], efforts: [], modes: [], agents: [], authMethods: [], cliProfiles: [], ...patch }
}

function openSelectValues(select: HTMLSelectElement): string[] {
  return [...select.querySelectorAll('option')].map(option => option.getAttribute('value') ?? '')
}

describe('HarnessForm profile and model selectors', () => {
  it('operator selects a Codex CLI profile and model-linked effort and saves the structured draft', async () => {
    // Given a Codex adapter whose option catalog includes profiles, models and image-only models
    const saved: HarnessProfileDraft[] = []
    const transport = fakeTransport({
      harnessOptions: async () => emptyOptions({
        models: [{ value: 'gpt-5.5', label: 'GPT-5.5', efforts: ['low', 'high', 'xhigh'] }, { value: 'gpt-image', label: 'GPT Image', efforts: [] }],
        efforts: ['low', 'high', 'xhigh'],
        cliProfiles: [{ value: 'deep-review', label: 'deep-review', description: 'gpt-5.5 · xhigh' }],
      }),
      saveHarness: async draft => {
        saved.push(draft)
        return harnessOf({ ...draft, id: draft.id ?? 'codex-1' })
      },
    })
    const view = mount(
      <HarnessForm
        adapters={[harnessAdapterOf({ id: 'codex', label: 'Codex', defaultCommand: 'codex', protocol: 'codex-app-server' })]}
        transport={transport}
        onSaved={() => undefined}
        onCancel={() => undefined}
      />,
    )
    await flush()
    const form = view.container
    // When filling name, CLI profile, model and reasoning effort and submitting
    typeInto(must<HTMLInputElement>(form, 'input[name="name"]'), 'Codex Review')
    selectOption(must<HTMLSelectElement>(form, 'select[name="cliProfile"]'), 'deep-review')
    selectOption(must<HTMLSelectElement>(form, 'select[name="model"]'), 'gpt-5.5')
    const effortSelect = must<HTMLSelectElement>(form, 'select[name="reasoningEffort"]')
    expect(openSelectValues(effortSelect)).toEqual(['', 'low', 'high', 'xhigh', '__custom__'])
    selectOption(effortSelect, 'xhigh')
    click(buttonByText(form, t('form.create')))
    await flush()
    // Then saved draft carries cliProfile, model and reasoningEffort without irrelevant fields
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ name: 'Codex Review', adapter: 'codex', cliProfile: 'deep-review', model: 'gpt-5.5', reasoningEffort: 'xhigh' })
    expect('settings' in (saved[0] as object)).toBe(false)
    expect('appDataDir' in (saved[0] as object)).toBe(false)

    // When picking an image model with empty effort levels, effort picker disables
    selectOption(must<HTMLSelectElement>(form, 'select[name="model"]'), 'gpt-image')
    expect((must<HTMLSelectElement>(form, 'select[name="reasoningEffort"]')).disabled).toBe(true)
  })

  it('operator applies the Claude Magpie preset and saves inline settings with Magpie model and effort', async () => {
    // Given Claude Code options exposing a local Magpie catalog and agents
    const saved: HarnessProfileDraft[] = []
    const transport = fakeTransport({
      harnessOptions: async () => emptyOptions({
        models: [{ value: 'sonnet', label: 'Sonnet', efforts: ['low', 'high'] }],
        magpieModels: [
          { value: 'kimi/kimi-1218-preview', label: 'Kimi Preview', efforts: ['high', 'xhigh', 'max'] },
          { value: 'auto/gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
        ],
        magpieBaseUrl: 'http://127.0.0.1:3425',
        agents: [{ value: 'Explore', label: 'Explore' }],
      }),
      saveHarness: async draft => {
        saved.push(draft)
        return harnessOf({ ...draft, id: draft.id ?? 'claude-magpie' })
      },
    })
    const view = mount(
      <HarnessForm
        adapters={[harnessAdapterOf({ id: 'claude-code', label: 'Claude Code', defaultCommand: 'claude', protocol: 'claude-stream-json' })]}
        transport={transport}
        onSaved={() => undefined}
        onCancel={() => undefined}
      />,
    )
    typeInto(must<HTMLInputElement>(view.container, 'input[name="name"]'), 'Claude Magpie')
    await flush()
    // When applying the Magpie preset and choosing effort and agent
    selectOption(must<HTMLSelectElement>(view.container, 'select[name="profilePreset"]'), 'magpie-claude')
    await flush()
    expect(must<HTMLSelectElement>(view.container, 'select[name="model"]').value).toBe('kimi/kimi-1218-preview')
    selectOption(must<HTMLSelectElement>(view.container, 'select[name="reasoningEffort"]'), 'xhigh')
    selectOption(must<HTMLSelectElement>(view.container, 'select[name="agent"]'), 'Explore')
    click(buttonByText(view.container, t('form.create')))
    await flush()
    // Then saved settings carry only Magpie base URL and token env plus model, effort and agent
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({
      name: 'Claude Magpie',
      adapter: 'claude-code',
      model: 'kimi/kimi-1218-preview',
      reasoningEffort: 'xhigh',
      agent: 'Explore',
      settings: { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'magpie' } },
    })
    expect('settingsPath' in (saved[0] as object)).toBe(false)
  })

  it('operator refuses invalid inline settings JSON before saving and supports custom model entry', async () => {
    // Given a Claude form with models loaded
    const saved: HarnessProfileDraft[] = []
    const transport = fakeTransport({
      harnessOptions: async () => emptyOptions({ models: [{ value: 'sonnet', label: 'Sonnet' }] }),
      saveHarness: async draft => {
        saved.push(draft)
        return harnessOf({ ...draft, id: draft.id ?? 'claude-x' })
      },
    })
    const view = mount(
      <HarnessForm
        adapters={[harnessAdapterOf({ id: 'claude-code', label: 'Claude Code', defaultCommand: 'claude' })]}
        transport={transport}
        onSaved={() => undefined}
        onCancel={() => undefined}
      />,
    )
    await flush()
    typeInto(must<HTMLInputElement>(view.container, 'input[name="name"]'), 'Claude Custom')
    typeInto(must<HTMLTextAreaElement>(view.container, 'textarea[name="settings"]'), '{ broken')
    // When submitting invalid inline settings JSON
    click(buttonByText(view.container, t('form.create')))
    // Then alert explains invalid settings and nothing is saved
    expect(must(view.container, '[role="alert"]').textContent).toBe(t('harness.form.settingsInvalid'))
    expect(saved).toEqual([])

    // Given valid settings cleared and custom model selected
    typeInto(must<HTMLTextAreaElement>(view.container, 'textarea[name="settings"]'), '')
    selectOption(must<HTMLSelectElement>(view.container, 'select[name="model"]'), '__custom__')
    typeInto(must<HTMLInputElement>(view.container, 'input[name="modelCustom"]'), 'provider/custom-model')
    // When saving, Then custom model is carried
    click(buttonByText(view.container, t('form.create')))
    await flush()
    expect(saved.map(row => row.model)).toEqual(['provider/custom-model'])
  })

  it('operator selects Antigravity appDataDir, mode, auth method and Magpie wrapper preset', async () => {
    // Given Antigravity ACP options with app-data directories and a detected wrapper command
    const saved: HarnessProfileDraft[] = []
    const probed: HarnessProfileDraft[] = []
    const transport = fakeTransport({
      harnessOptions: async (request) => {
        probed.push(request.harness)
        return emptyOptions({
          appDataDirs: [{ value: 'antigravity-cli', label: 'antigravity-cli' }, { value: 'antigravity-cli-magpie', label: 'antigravity-cli-magpie' }],
          modes: [{ value: 'default', label: 'Default' }, { value: 'plan', label: 'Plan' }],
          authMethods: [{ value: 'gemini-api-key', label: 'Gemini API key' }],
          commands: ['/opt/wrappers/agy-magpie', '/usr/local/bin/agy'],
        })
      },
      saveHarness: async draft => {
        saved.push(draft)
        return harnessOf({ ...draft, id: draft.id ?? 'agy-1' })
      },
    })
    const view = mount(
      <HarnessForm
        adapters={[harnessAdapterOf({ id: 'antigravity', label: 'Antigravity', defaultCommand: 'agy', protocol: 'acp' })]}
        transport={transport}
        onSaved={() => undefined}
        onCancel={() => undefined}
      />,
    )
    typeInto(must<HTMLInputElement>(view.container, 'input[name="name"]'), 'AGY Profile')
    await flush()
    // When selecting app-data-dir, mode and auth method and saving
    selectOption(must<HTMLSelectElement>(view.container, 'select[name="appDataDir"]'), 'antigravity-cli-magpie')
    selectOption(must<HTMLSelectElement>(view.container, 'select[name="sessionMode"]'), 'plan')
    selectOption(must<HTMLSelectElement>(view.container, 'select[name="authMethod"]'), 'gemini-api-key')
    click(buttonByText(view.container, t('form.create')))
    await flush()
    // Then all three ACP profile fields are saved
    expect(saved[0]).toMatchObject({ appDataDir: 'antigravity-cli-magpie', sessionMode: 'plan', authMethod: 'gemini-api-key' })

    // When applying the Magpie wrapper preset afterwards
    selectOption(must<HTMLSelectElement>(view.container, 'select[name="profilePreset"]'), 'magpie-wrapper')
    await flush()
    // Then command switches to wrapper, inline settings stay empty and probe omitted settings
    expect(must<HTMLInputElement>(view.container, 'input[name="command"]').value).toBe('/opt/wrappers/agy-magpie')
    expect(must<HTMLTextAreaElement>(view.container, 'textarea[name="settings"]').value).toBe('')
    expect(probed.some(d => d.command === '/opt/wrappers/agy-magpie' && d.settings === undefined)).toBe(true)
  })

  it('operator duplicates an existing Harness card into a prefilled create form without reusing its id', async () => {
    // Given an existing Harness profile on the Harness tab
    const existing = harnessOf({ id: 'claude-work', name: 'Claude Work', adapter: 'claude-code', model: 'sonnet', reasoningEffort: 'high' })
    const transport = fakeTransport({
      state: async () => ({ ...stateOf([]), harnesses: [existing], harnessAdapters: [harnessAdapterOf({ id: 'claude-code', label: 'Claude Code', defaultCommand: 'claude' })] }),
      harnessOptions: async () => emptyOptions({ models: [{ value: 'sonnet', label: 'Sonnet', efforts: ['low', 'high'] }], efforts: ['low', 'high'] }),
      saveHarness: async draft => harnessOf({ ...draft, id: draft.id ?? 'new-copy-id' }),
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    click(buttonByText(view.container, t('agents.tab.harness')))
    await flush()
    // Then the card shows model and reasoning effort without duplicate labels
    const card = must(view.container, '[data-dsh-part="harness-card"]')
    expect(card.textContent).toContain('sonnet')
    expect(card.textContent).toContain('high')
    expect([...card.querySelectorAll('dt')].filter(d => d.textContent === t('harness.card.model'))).toHaveLength(1)
    // When clicking Duplicate
    click(buttonByText(card as HTMLElement, t('harness.card.duplicate')))
    await flush()
    const form = must(view.container, '[data-dsh-part="harness-form"]')
    // Then form opens as create with fresh id and copied values
    expect(must<HTMLInputElement>(form, 'input[name="id"]').value).toBe('')
    expect(must<HTMLInputElement>(form, 'input[name="id"]').readOnly).toBe(false)
    expect(must<HTMLInputElement>(form, 'input[name="name"]').value).toBe('Claude Work ' + t('harness.form.copySuffix'))
    expect(must<HTMLSelectElement>(form, 'select[name="model"]').value).toBe('sonnet')
    expect(must<HTMLSelectElement>(form, 'select[name="reasoningEffort"]').value).toBe('high')
    click(buttonByText(form as HTMLElement, t('form.create')))
    await flush()
    expect('id' in (transport.harnessSaves[0] as object)).toBe(false)
    expect(transport.harnessSaves[0]).toMatchObject({ model: 'sonnet', reasoningEffort: 'high' })
  })
})

describe('Model selector runtime controls on mirror sessions', () => {
  function mirrorStatus(model = 'gemini-4-neon', profileName = 'AGY One'): NativeMirrorStatusView {
    return {
      localSessionId: 'mirror-live-1',
      title: profileName,
      profileName,
      profileId: 'agy1',
      status: 'idle',
      running: false,
      model,
      reasoningEffort: 'low',
      options: {
        models: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon' }, { value: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro' }],
        efforts: ['low', 'high', 'xhigh'],
        modes: [{ value: 'default', label: 'Default' }, { value: 'plan', label: 'Plan' }],
        agents: [],
        authMethods: [],
        cliProfiles: [],
      },
    }
  }

  it('user changes live model and switches Harness profile directly without fake pending labels', async () => {
    // Given a mirror session with a stale pending target in the store
    const profiles: HarnessProfile[] = [harnessOf({ id: 'agy1', name: 'AGY One' }), harnessOf({ id: 'claude', name: 'Claude Pro', adapter: 'claude-code' })]
    const state = { ...stateOf([]), harnesses: profiles, harnessAdapters: [harnessAdapterOf({ id: 'antigravity' }), harnessAdapterOf({ id: 'claude-code' })] }
    let currentStatus = mirrorStatus()
    const configured: Array<{ localSessionId: string; model?: string }> = []
    const switched: Array<{ localSessionId: string; target: { kind: string } }> = []
    const transport = fakeTransport({
      state: async () => state,
      nativeMirrorStatus: async () => currentStatus,
      nativeMirrorConfigure: async request => {
        configured.push({ localSessionId: request.localSessionId, ...(request.model === undefined ? {} : { model: request.model }) })
        currentStatus = { ...currentStatus, model: request.model ?? currentStatus.model }
        return { status: currentStatus }
      },
      nativeMirrorSwitch: async request => {
        switched.push({ localSessionId: request.localSessionId, target: request.target })
        currentStatus = mirrorStatus('sonnet', 'Claude Pro')
        return { sessionId: request.localSessionId, mirror: true }
      },
    })
    const bridge = createMirrorBridge(['mirror-live-1'])
    const targets = createAgentTargetStore()
    targets.set('mirror-live-1', { target: { kind: 'harness', harnessId: 'agy1' }, label: 'Stale Pending Label' })
    const dismissed: string[] = []
    const view = mount(
      <div>
        <MirrorModelLabel sessionId="mirror-live-1" bridge={bridge} transport={transport} targets={targets} />
        <AgentModelMenuPane
          sessionId="mirror-live-1"
          transport={transport}
          faces={createSessionFaces()}
          cache={createMentionStateCache()}
          bridge={bridge}
          targets={targets}
          dismiss={() => { dismissed.push('dismiss') }}
        />
      </div>,
    )
    await flush()
    await flush()
    // Then label shows real model from mirror status rather than stale pending label
    const label = must(view.container, '[data-dsh-part="mirror-model-label"]').textContent
    expect(label.includes('Stale Pending Label')).toBe(false)
    expect(label).toContain('Gemini 4 Neon')
    // When selecting another model in the runtime selector
    selectOption(must<HTMLSelectElement>(view.container, 'select[data-dsh-part="mirror-runtime-model"]'), 'gemini-3.1-pro')
    await flush()
    await flush()
    // Then nativeMirrorConfigure applied it and the label refreshed
    expect(configured).toEqual([{ localSessionId: 'mirror-live-1', model: 'gemini-3.1-pro' }])
    expect(must<HTMLSelectElement>(view.container, 'select[data-dsh-part="mirror-runtime-model"]').value).toBe('gemini-3.1-pro')

    // When clicking another Harness profile in the menu on this mirror session
    click(must(view.container, 'button[data-target-key="harness:claude"]'))
    await flush()
    await flush()
    // Then nativeMirrorSwitch ran on the same session, no fake pending set, and pane dismissed
    expect(switched).toEqual([{ localSessionId: 'mirror-live-1', target: { kind: 'harness', harnessId: 'claude' } }])
    expect(dismissed).toEqual(['dismiss'])
    expect(targets.get('mirror-live-1')).toBe(undefined)
  })

  it('user picking a DSH member on a mirror session opens the new non-mirror DSH session', async () => {
    // Given a mirror session and a squad with a DSH member
    const member = memberOf({ id: 'm-dsh', teamId: 'team-a', name: 'DshReviewer', preset: 'liangshen' })
    const team = teamOf({ id: 'team-a', name: 'Squad A', members: [member] })
    const transport = fakeTransport({
      state: async () => ({ ...stateOf([team]), harnesses: [] }),
      nativeMirrorStatus: async () => mirrorStatus(),
      nativeMirrorSwitch: async () => ({ sessionId: 'dsh-fresh-77', mirror: false }),
    })
    const bridge = createMirrorBridge(['mirror-live-1'])
    const faces = createSessionFaces()
    const opened: string[] = []
    faces.offerOpener((sessionId) => { opened.push(sessionId) })
    const dismissed: string[] = []
    const view = mount(
      <AgentModelMenuPane
        sessionId="mirror-live-1"
        transport={transport}
        faces={faces}
        cache={createMentionStateCache()}
        bridge={bridge}
        dismiss={() => { dismissed.push('dismiss') }}
      />,
    )
    await flush()
    // When choosing the DSH member in the menu
    click(must(view.container, 'button[data-target-key^="member:"]'))
    await flush()
    await flush()
    // Then a new DSH session was opened via opener and pane dismissed
    expect(opened).toEqual(['dsh-fresh-77'])
    expect(dismissed).toEqual(['dismiss'])
  })

  it('user clicks live Harness label on a mirror to open the real switcher pane and restores official label on cleanup', async () => {
    // Given an official-looking model trigger button and a mirror session in bridge
    const trigger = document.createElement('button')
    trigger.setAttribute('aria-haspopup', 'menu')
    trigger.setAttribute('aria-expanded', 'false')
    trigger.style.color = 'rgb(20, 30, 40)'
    Object.defineProperty(trigger, 'getBoundingClientRect', { value: () => ({ left: 596, right: 690, top: 300, height: 28, width: 94, bottom: 328 }) })
    const labelSpan = document.createElement('span')
    labelSpan.style.color = 'rgb(20, 30, 40)'
    const labelSlot = document.createElement('span')
    labelSlot.setAttribute('data-slot', 'conversation.input.model.label')
    labelSlot.style.display = 'contents'
    const labelMarker = document.createElement('span')
    labelMarker.setAttribute('data-dsh-part', 'mirror-model-label')
    labelMarker.textContent = 'placeholder'
    labelSlot.appendChild(labelMarker)
    labelSpan.appendChild(labelSlot)
    Object.defineProperty(labelSpan, 'getBoundingClientRect', { value: () => ({ left: 600, right: 680, top: 300, height: 28, width: 80, bottom: 328 }) })
    const captionSpan = document.createElement('span')
    captionSpan.textContent = 'high'
    trigger.appendChild(labelSpan)
    trigger.appendChild(captionSpan)
    document.body.appendChild(trigger)
    const bridge = createMirrorBridge(['mirror-bridge-1'])
    const status = mirrorStatus('gemini-4-neon', 'AGY One')
    const transport = fakeTransport({ nativeMirrorStatus: async () => status })
    const { MirrorTriggerLabelBridge } = await import('../src/client/mirror-trigger-label.tsx')
    const view = mount(<MirrorTriggerLabelBridge sessionId="mirror-bridge-1" bridge={bridge} transport={transport} menu={{ faces: createSessionFaces(), cache: createMentionStateCache(), getCwd: () => '/work', ensureSessionListed: async () => undefined }} />)
    try {
      await flush()
      await act(async () => { await new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()) }) })
      await flush()
      // Then overlay button paints model label in original non-transparent color
      const button = must<HTMLButtonElement>(document.body, '[data-dsh-part="mirror-trigger-label"]')
      expect(button.tagName).toBe('BUTTON')
      expect(button.textContent).toContain('Gemini 4 Neon')
      expect(button.style.color).toBe('rgb(20, 30, 40)')
      expect(labelSpan.style.color).toBe('transparent')
      expect(captionSpan.hasAttribute('data-dsh-agents-mirror-caption')).toBe(true)
      // When clicking the trigger button, popover opens hosting AgentModelMenuPane runtime controls
      click(button)
      await flush()
      await flush()
      const popover = must(document.body, '[data-dsh-part="mirror-switcher-popover"]')
      expect(popover.getAttribute('data-dsh-part')).toBe('mirror-switcher-popover')
      expect(must<HTMLSelectElement>(popover, 'select[data-dsh-part="mirror-runtime-model"]').value).toBe('gemini-4-neon')
    } finally {
      unmount(view)
      trigger.remove()
    }
    // Then cleanup restores original span color and removes overlay button and popover
    expect(labelSpan.style.color).toBe('rgb(20, 30, 40)')
    expect(captionSpan.hasAttribute('data-dsh-agents-mirror-caption')).toBe(false)
    expect(document.querySelector('[data-dsh-part="mirror-trigger-label"]') === null).toBe(true)
    expect(document.querySelector('[data-dsh-part="mirror-switcher-popover"]') === null).toBe(true)
  })
})

describe('Review regression guards on wrapper settings and mirror labels', () => {
  function runtimeStatusOf(model: string, profileName: string): NativeMirrorStatusView {
    return {
      localSessionId: 'mirror-local',
      title: profileName,
      profileName,
      status: 'idle',
      running: false,
      model,
      reasoningEffort: 'low',
      sessionMode: 'default',
      options: {
        models: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon' }, { value: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro' }],
        efforts: ['low', 'high', 'xhigh'],
        modes: [{ value: 'default', label: 'Default' }, { value: 'plan', label: 'Plan' }],
        agents: [],
        authMethods: [],
        cliProfiles: [],
      },
    }
  }
  it('operator disables Settings inputs and omits them on save when an agy-magpie wrapper command is set', async () => {
    // Given a harness seed using agy-magpie with legacy settings fields
    const saved: HarnessProfileDraft[] = []
    const seed = harnessOf({ id: 'agw', name: 'AGW', adapter: 'antigravity', command: '/home/zcl/.local/bin/agy-magpie', settings: { modelProvider: 'gemini' }, settingsPath: '/tmp/s.json' })
    const transport = fakeTransport({
      harnessOptions: async () => emptyOptions(),
      saveHarness: async draft => {
        saved.push(draft)
        return seed
      },
    })
    const view = mount(
      <HarnessForm
        harness={seed}
        adapters={[harnessAdapterOf({ id: 'antigravity', label: 'Antigravity', defaultCommand: 'agy', protocol: 'acp' })]}
        transport={transport}
        onSaved={() => undefined}
        onCancel={() => undefined}
      />,
    )
    await flush()
    expect(must<HTMLTextAreaElement>(view.container, 'textarea[name="settings"]').disabled).toBe(true)
    expect(must<HTMLSelectElement>(view.container, 'select[name="settingsPath"]').disabled).toBe(true)
    expect(view.container.textContent).toContain(t('harness.form.wrapperSettingsHint'))
    // When submitting the form
    click(must<HTMLButtonElement>(view.container, 'button[type="submit"]'))
    await flush()
    // Then the saved draft omits wrapper-incompatible settings and settingsPath
    expect(saved).toHaveLength(1)
    expect('settings' in (saved[0] as object)).toBe(false)
    expect('settingsPath' in (saved[0] as object)).toBe(false)
  })

  it('user sees selected runtime values without empty options once model effort and mode are non-empty', async () => {
    // Given a mirror status with non-empty model, effort and mode values
    const status = runtimeStatusOf('gemini-4-neon', 'AGY One')
    const transport = fakeTransport({
      state: async () => ({ ...stateOf([]), harnesses: [], harnessAdapters: [] }),
      nativeMirrorStatus: async () => status,
    })
    const view = mount(
      <AgentModelMenuPane
        sessionId="mirror-pinned"
        transport={transport}
        faces={createSessionFaces()}
        cache={createMentionStateCache()}
        bridge={createMirrorBridge(['mirror-pinned'])}
        dismiss={() => undefined}
      />,
    )
    // When mirror status loads
    await flush()
    await flush()
    // Then selects show their concrete current values and no empty options
    const modelSelect = must<HTMLSelectElement>(view.container, 'select[data-dsh-part="mirror-runtime-model"]')
    const effortSelect = must<HTMLSelectElement>(view.container, 'select[data-dsh-part="mirror-runtime-effort"]')
    const modeSelect = must<HTMLSelectElement>(view.container, 'select[data-dsh-part="mirror-runtime-mode"]')
    expect(modelSelect.value).toBe('gemini-4-neon')
    expect(effortSelect.value).toBe('low')
    expect(modeSelect.value).toBe('default')
    expect(modelSelect.querySelector('option[value=""]') === null).toBe(true)
    expect(effortSelect.querySelector('option[value=""]') === null).toBe(true)
    expect(modeSelect.querySelector('option[value=""]') === null).toBe(true)
  })

  it('user sees disabled placeholders rather than the first catalog item when runtime values are unpinned', async () => {
    // Given an unpinned mirror status (model, reasoningEffort and sessionMode undefined) with non-empty catalogs
    const base = runtimeStatusOf('gemini-4-neon', 'AGY One')
    const unpinned: NativeMirrorStatusView = {
      localSessionId: base.localSessionId, title: base.title, profileName: base.profileName,
      status: 'idle', running: false, options: base.options,
    }
    const transport = fakeTransport({
      state: async () => ({ ...stateOf([]), harnesses: [], harnessAdapters: [] }),
      nativeMirrorStatus: async () => unpinned,
    })
    const view = mount(
      <AgentModelMenuPane
        sessionId="mirror-unpinned"
        transport={transport}
        faces={createSessionFaces()}
        cache={createMentionStateCache()}
        bridge={createMirrorBridge(['mirror-unpinned'])}
        dismiss={() => undefined}
      />,
    )
    // When mirror status loads
    await flush()
    await flush()
    // Then selects keep value "" on disabled placeholders instead of falling back to first option
    const modelSelect = must<HTMLSelectElement>(view.container, 'select[data-dsh-part="mirror-runtime-model"]')
    const effortSelect = must<HTMLSelectElement>(view.container, 'select[data-dsh-part="mirror-runtime-effort"]')
    const modeSelect = must<HTMLSelectElement>(view.container, 'select[data-dsh-part="mirror-runtime-mode"]')
    expect(modelSelect.value).toBe('')
    expect(effortSelect.value).toBe('')
    expect(modeSelect.value).toBe('')
    expect(must<HTMLOptionElement>(modelSelect, 'option[value=""]').disabled).toBe(true)
    expect(must<HTMLOptionElement>(effortSelect, 'option[value=""]').disabled).toBe(true)
    expect(must<HTMLOptionElement>(modeSelect, 'option[value=""]').disabled).toBe(true)
    expect(must<HTMLOptionElement>(modelSelect, 'option[value=""]').textContent).toBe(t('harness.form.modelDefault'))
    expect(must<HTMLOptionElement>(modeSelect, 'option[value=""]').textContent).toBe(t('harness.form.sessionModeEmpty'))
    expect(modelSelect.querySelector('option[value=""]:not([disabled])') === null).toBe(true)
    expect(effortSelect.querySelector('option[value=""]:not([disabled])') === null).toBe(true)
    expect(modeSelect.querySelector('option[value=""]:not([disabled])') === null).toBe(true)
  })

  it('user leaves original labels untouched when two model triggers share an ambiguous container', async () => {
    // Given two model trigger buttons in the same body container
    const makeTrigger = (): { button: HTMLButtonElement; label: HTMLSpanElement } => {
      const button = document.createElement('button')
      button.setAttribute('aria-haspopup', 'menu')
      const label = document.createElement('span')
      const labelSlot = document.createElement('span')
      labelSlot.setAttribute('data-slot', 'conversation.input.model.label')
      labelSlot.style.display = 'contents'
      const marker = document.createElement('span')
      marker.setAttribute('data-dsh-part', 'mirror-model-label')
      marker.textContent = 'default'
      labelSlot.appendChild(marker)
      label.appendChild(labelSlot)
      Object.defineProperty(label, 'getBoundingClientRect', { value: () => ({ left: 600, right: 680, top: 300, height: 28, width: 80, bottom: 328 }) })
      button.appendChild(label)
      document.body.appendChild(button)
      return { button, label }
    }
    const one = makeTrigger()
    const two = makeTrigger()
    const bridge = createMirrorBridge(['mirror-amb'])
    const status = runtimeStatusOf('gemini-4-neon', 'AGY One')
    const transport = fakeTransport({ nativeMirrorStatus: async () => status })
    const { MirrorTriggerLabelBridge } = await import('../src/client/mirror-trigger-label.tsx')
    // When mounting the bridge, Then no overlay is rendered and neither original span is hidden
    const view = mount(<MirrorTriggerLabelBridge sessionId="mirror-amb" bridge={bridge} transport={transport} />)
    await flush()
    await act(async () => { await new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()) }) })
    try {
      expect(document.querySelector('[data-dsh-part="mirror-trigger-label"]') === null).toBe(true)
      expect(one.label.style.color).toBe('')
      expect(two.label.style.color).toBe('')
    } finally {
      unmount(view)
      one.button.remove()
      two.button.remove()
    }
  })
  it('operator omits stale settings and settingsPath from wrapper preset option probes immediately', async () => {
    // Given an agy form with legacy settings and settingsPath and a detected agy-magpie wrapper command
    const probed: HarnessProfileDraft[] = []
    const seed = harnessOf({ id: 'ag-probe', name: 'AG Probe', adapter: 'antigravity', command: 'agy', settingsPath: '/tmp/s.json', settings: { a: 1 } })
    const transport = fakeTransport({
      harnessOptions: async request => {
        probed.push(request.harness)
        return emptyOptions({ commands: ['/home/zcl/.local/bin/agy-magpie'] })
      },
    })
    const view = mount(
      <HarnessForm
        harness={seed}
        adapters={[harnessAdapterOf({ id: 'antigravity', label: 'Antigravity', defaultCommand: 'agy', protocol: 'acp' })]}
        transport={transport}
        onSaved={() => undefined}
        onCancel={() => undefined}
      />,
    )
    await flush()
    // When selecting the magpie-wrapper preset before React re-renders command state
    selectOption(must<HTMLSelectElement>(view.container, 'select[name="profilePreset"]'), 'magpie-wrapper')
    await flush()
    // Then wrapper probes omit settings and settingsPath and report no probe failure
    const wrapperProbes = probed.filter(item => item.command !== undefined && item.command.includes('agy-magpie'))
    expect(wrapperProbes.length).toBeGreaterThan(0)
    expect(wrapperProbes.every(item => item.settings === undefined && item.settingsPath === undefined)).toBe(true)
    expect(view.container.textContent.includes(t('harness.form.presetApplied'))).toBe(true)
  })

})
