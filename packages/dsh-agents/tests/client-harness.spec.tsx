// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { AgentsPage } from '../src/client/AgentsPage.tsx'
import { MemberCard } from '../src/client/MemberCard.tsx'
import { HarnessForm } from '../src/client/HarnessForm.tsx'
import { RunHistory } from '../src/client/RunHistory.tsx'
import { AgentsApiError, createAgentsTransport } from '../src/client/host-api.ts'
import { t } from '../src/client/locales.ts'
import { derivedHarnessToolName } from '../src/protocol.ts'
import type { MemberDraft, RunRecord } from '../src/protocol.ts'
import { activeTooltip, buttonByText, click, flush, helpButtonFor, mount, selectOption, typeInto, unmountAll } from './render.tsx'
import { fakeTransport, harnessAdapterOf, harnessOf, memberOf, runOf, stateOf, teamOf } from './agents-fixtures.ts'

afterEach(() => { unmountAll() })

function must(container: ParentNode, selector: string): Element {
  const found = container.querySelector(selector)
  if (found === null) throw new Error('no element matching ' + selector)
  return found
}

function openSquad(container: HTMLElement): void {
  click(must(container, '[aria-label="' + t('list.open', { name: 'Squad one' }) + '"]'))
}

function openHarnessTab(container: HTMLElement): void {
  click(buttonByText(container, t('agents.tab.harness')))
}

describe('the harness management view', () => {
  it('operator sees the harness tab list profiles with adapter, tool name, command, model and transport', async () => {
    // Given a Host publishing two harness profiles and their adapter
    const transport = fakeTransport({
      state: async () => ({
        ...stateOf([teamOf()]),
        harnesses: [
          harnessOf({ id: 'codex-cli', name: 'Codex CLI', adapter: 'codex', model: 'gpt-5' }),
          harnessOf({ id: 'remote-codex', name: 'Remote Codex', adapter: 'missing-adapter', transport: 'ssh', sshHost: 'local1', enabled: false }),
        ],
        harnessAdapters: [harnessAdapterOf({ id: 'codex', label: 'Codex adapter', defaultCommand: 'codex' })],
        sshHosts: ['local1'],
      }),
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    // When the operator switches to the harness tab
    openHarnessTab(view.container)
    // Then each profile carries its adapter label, id, derived tool name, command, model and transport
    const cards = view.container.querySelectorAll('[data-dsh-part="harness-card"]')
    expect(cards).toHaveLength(2)
    const first = cards[0] as HTMLElement
    expect(first.textContent).toContain('Codex CLI')
    expect(first.textContent).toContain('Codex adapter')
    expect(first.textContent).toContain('codex-cli')
    expect(first.textContent).toContain(derivedHarnessToolName('codex-cli'))
    expect(first.textContent).toContain('codex')
    expect(first.textContent).toContain('gpt-5')
    expect(first.textContent).toContain(t('harness.card.transportLocal'))
    expect(first.textContent).toContain(t('harness.card.enabled'))
    const second = cards[1] as HTMLElement
    expect(second.textContent).toContain('missing-adapter')
    expect(second.textContent).toContain(t('harness.card.transportSsh', { host: 'local1' }))
    expect(second.textContent).toContain(t('harness.card.disabled'))
    // And the squad list is replaced by the harness panel
    expect(view.container.querySelector('[data-dsh-part="squad-list"]')).toBeNull()
  })

  it('operator sees an empty harness view and creates a profile through a full draft', async () => {
    // Given a Host with one adapter and no configured profiles
    const transport = fakeTransport({
      state: async () => ({
        ...stateOf([teamOf()]),
        harnesses: [],
        harnessAdapters: [harnessAdapterOf({ id: 'codex', label: 'Codex adapter', defaultCommand: 'codex' })],
        sshHosts: ['local1'],
      }),
      saveHarness: async draft => harnessOf({ ...draft, id: draft.id ?? 'codex-cli', enabled: draft.enabled ?? true }),
      harnessOptions: async () => ({ models: [{ value: 'gpt-5', label: 'GPT-5' }], efforts: ['low', 'high'], modes: [], agents: [], authMethods: [], cliProfiles: [] }),
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    openHarnessTab(view.container)
    // Then the empty state explains what a harness profile is for
    expect(must(view.container, '[data-dsh-part="harness-empty"]').textContent).toContain(t('harness.empty'))
    // When the operator opens the add form and fills every field
    click(buttonByText(view.container, t('harness.add')))
    const form = must(view.container, '[data-dsh-part="harness-form"]')
    selectOption(must(form, 'select[name="adapter"]') as HTMLSelectElement, 'codex')
    typeInto(must(form, 'input[name="name"]') as HTMLInputElement, 'Codex CLI')
    typeInto(must(form, 'input[name="id"]') as HTMLInputElement, 'codex-cli')
    typeInto(must(form, 'textarea[name="description"]') as HTMLTextAreaElement, 'Runs Codex')
    typeInto(must(form, 'input[name="command"]') as HTMLInputElement, '/usr/local/bin/codex')
    await flush()
    selectOption(must(form, 'select[name="model"]') as HTMLSelectElement, 'gpt-5')
    typeInto(must(form, 'textarea[name="args"]') as HTMLTextAreaElement, 'exec\n\n--json\n')
    typeInto(must(form, 'textarea[name="env"]') as HTMLTextAreaElement, 'OPENAI_API_KEY=sk-test\nEMPTY=\n')
    typeInto(must(form, 'input[name="cwd"]') as HTMLInputElement, '/repo')
    selectOption(must(form, 'select[name="transport"]') as HTMLSelectElement, 'ssh')
    selectOption(must(form, 'select[name="sshHost"]') as HTMLSelectElement, 'local1')
    typeInto(must(form, 'input[name="timeoutMs"]') as HTMLInputElement, '600000')
    click(buttonByText(form as HTMLElement, t('form.create')))
    await flush()
    // Then one valid draft reaches the Host with normalized args and env
    expect(transport.harnessSaves).toEqual([{
      id: 'codex-cli',
      name: 'Codex CLI',
      adapter: 'codex',
      description: 'Runs Codex',
      enabled: true,
      command: '/usr/local/bin/codex',
      model: 'gpt-5',
      args: ['exec', '--json'],
      env: { OPENAI_API_KEY: 'sk-test', EMPTY: '' },
      cwd: '/repo',
      transport: 'ssh',
      sshHost: 'local1',
      timeoutMs: 600000,
      permissions: 'auto',
    }])
    // And the form closes after the refresh lands
    expect(view.container.querySelector('[data-dsh-part="harness-form"]')).toBeNull()
    expect(transport.reads).toBeGreaterThan(1)
  })

  it('operator edits a harness profile and the draft carries the id with toggled enabled, model, args and env', async () => {
    // Given a Host with an enabled profile carrying a model, args and env
    const existing = harnessOf({ id: 'codex-cli', name: 'Codex CLI', adapter: 'codex', enabled: true, model: 'old-model', args: ['--old'], env: { OLD: '1' } })
    const transport = fakeTransport({
      state: async () => ({ ...stateOf([teamOf()]), harnesses: [existing], harnessAdapters: [harnessAdapterOf()] }),
      saveHarness: async draft => harnessOf({ ...draft, id: draft.id ?? 'codex-cli', enabled: draft.enabled ?? true }),
      harnessOptions: async () => ({ models: [{ value: 'gpt-5', label: 'GPT-5' }], efforts: ['low', 'high'], modes: [], agents: [], authMethods: [], cliProfiles: [] }),
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    openHarnessTab(view.container)
    // When the operator opens the edit form
    click(buttonByText(must(view.container, '[data-dsh-part="harness-card"]') as HTMLElement, t('harness.card.edit')))
    const form = must(view.container, '[data-dsh-part="harness-form"]')
    // Then the id is read-only and the stored values are loaded
    const idInput = must(form, 'input[name="id"]') as HTMLInputElement
    expect(idInput.readOnly).toBe(true)
    expect(idInput.value).toBe('codex-cli')
    expect(form.textContent).toContain(t('harness.form.idHintTool', { tool: derivedHarnessToolName('codex-cli') }))
    expect((must(form, 'select[name="model"]') as HTMLSelectElement).value).toBe('old-model')
    expect((must(form, 'textarea[name="args"]') as HTMLTextAreaElement).value).toBe('--old')
    expect((must(form, 'textarea[name="env"]') as HTMLTextAreaElement).value).toBe('OLD=1')
    // When the operator toggles enabled and edits model, args and env
    await flush()
    click(must(form, 'input[name="enabled"]'))
    selectOption(must(form, 'select[name="model"]') as HTMLSelectElement, 'gpt-5')
    typeInto(must(form, 'textarea[name="args"]') as HTMLTextAreaElement, 'exec\n--json')
    typeInto(must(form, 'textarea[name="env"]') as HTMLTextAreaElement, 'OPENAI_API_KEY=sk-new')
    click(buttonByText(form as HTMLElement, t('form.save')))
    await flush()
    // Then the update names the same profile and carries every toggled value
    expect(transport.harnessSaves).toEqual([{
      id: 'codex-cli',
      name: 'Codex CLI',
      adapter: 'codex',
      enabled: false,
      model: 'gpt-5',
      args: ['exec', '--json'],
      env: { OPENAI_API_KEY: 'sk-new' },
      transport: 'local',
      permissions: 'auto',
    }])
  })

  it('operator deletes a harness profile only after confirming the two-step control', async () => {
    // Given a Host with one configured profile
    const transport = fakeTransport({
      state: async () => ({ ...stateOf([teamOf()]), harnesses: [harnessOf()], harnessAdapters: [harnessAdapterOf()] }),
      deleteHarness: async () => {},
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    openHarnessTab(view.container)
    const card = must(view.container, '[data-dsh-part="harness-card"]') as HTMLElement
    // When the operator taps delete once
    click(buttonByText(card, t('harness.card.delete')))
    // Then nothing is sent and a confirm control takes its place
    expect(transport.harnessDeletes).toEqual([])
    click(buttonByText(card, t('harness.card.deleteConfirm')))
    await flush()
    // Then the profile is deleted by id through the route and the page refreshes
    expect(transport.harnessDeletes).toEqual(['codex-cli'])
    expect(transport.reads).toBeGreaterThan(1)
  })

  it('operator probes harness profiles and sees each version or refusal inline', async () => {
    // Given a Host whose probe answers a version for one profile and refuses the other
    const transport = fakeTransport({
      state: async () => ({
        ...stateOf([teamOf()]),
        harnesses: [
          harnessOf({ id: 'codex-cli', name: 'Codex CLI' }),
          harnessOf({ id: 'broken-cli', name: 'Broken CLI' }),
        ],
        harnessAdapters: [harnessAdapterOf()],
      }),
      probeHarness: async (harnessId: string) => {
        if (harnessId === 'codex-cli') return '0.9.1'
        throw new AgentsApiError('rejected', t('error.rejected', { detail: 'probe timed out' }))
      },
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    openHarnessTab(view.container)
    // When the operator probes each profile
    click(buttonByText(must(view.container, '[data-dsh-part="harness-card"]') as HTMLElement, t('harness.card.probe')))
    await flush()
    const cards = view.container.querySelectorAll('[data-dsh-part="harness-card"]')
    click(buttonByText(cards[1] as HTMLElement, t('harness.card.probe')))
    await flush()
    // Then the first states its version and the second states the refusal sentence
    const firstProbe = must(cards[0] as HTMLElement, '[data-dsh-part="harness-probe"]')
    expect(firstProbe.textContent).toBe(t('harness.card.probeVersion', { version: '0.9.1' }))
    const secondProbe = must(cards[1] as HTMLElement, '[data-dsh-part="harness-probe"]')
    expect(secondProbe.textContent).toBe(t('error.rejected', { detail: 'probe timed out' }))
    expect(secondProbe.getAttribute('role')).toBe('alert')
    expect(transport.harnessProbes).toEqual(['codex-cli', 'broken-cli'])
  })

  it('operator sees the add form state that no harness sub-plugin is installed', async () => {
    // Given a Host with no installed harness adapter
    const transport = fakeTransport({
      state: async () => ({ ...stateOf([teamOf()]), harnesses: [], harnessAdapters: [] }),
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    openHarnessTab(view.container)
    click(buttonByText(view.container, t('harness.add')))
    const form = must(view.container, '[data-dsh-part="harness-form"]')
    // Then the form states the missing sub-plugin
    expect(form.textContent).toContain(t('harness.form.noAdapters'))
    // When the operator tries to submit
    typeInto(must(form, 'input[name="name"]') as HTMLInputElement, 'Broken')
    click(buttonByText(form as HTMLElement, t('form.create')))
    await flush()
    // Then the refusal is announced and no draft is posted
    expect(must(form, '[role="alert"]').textContent).toBe(t('harness.form.noAdapters'))
    expect(transport.harnessSaves).toEqual([])
  })

  it('operator is told about an invalid id, a bad env line and a bad timeout before any save is posted', async () => {
    // Given a Host with an adapter whose save is not expected yet
    const transport = fakeTransport({
      state: async () => ({ ...stateOf([teamOf()]), harnesses: [], harnessAdapters: [harnessAdapterOf()] }),
      saveHarness: async draft => harnessOf({ ...draft, id: draft.id ?? 'good-id', enabled: draft.enabled ?? true }),
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    openHarnessTab(view.container)
    click(buttonByText(view.container, t('harness.add')))
    const form = must(view.container, '[data-dsh-part="harness-form"]')
    typeInto(must(form, 'input[name="name"]') as HTMLInputElement, 'Good CLI')
    // When the operator types an id outside the slug alphabet
    typeInto(must(form, 'input[name="id"]') as HTMLInputElement, 'Good_ID')
    click(buttonByText(form as HTMLElement, t('form.create')))
    await flush()
    // Then the id validation names the rule and nothing was saved
    expect(must(form, '[role="alert"]').textContent).toBe(t('harness.form.idInvalid'))
    // When the id is fixed but an env line is not KEY=VALUE
    typeInto(must(form, 'input[name="id"]') as HTMLInputElement, 'good-id')
    typeInto(must(form, 'textarea[name="env"]') as HTMLTextAreaElement, 'GOOD=1\nnot a pair\n')
    click(buttonByText(form as HTMLElement, t('form.create')))
    await flush()
    // Then the bad line is named with its number
    expect(must(form, '[role="alert"]').textContent).toBe(t('harness.form.envInvalid', { line: '2', text: 'not a pair' }))
    // When the env is fixed but the timeout is out of range
    typeInto(must(form, 'textarea[name="env"]') as HTMLTextAreaElement, 'GOOD=1')
    typeInto(must(form, 'input[name="timeoutMs"]') as HTMLInputElement, '500')
    click(buttonByText(form as HTMLElement, t('form.create')))
    await flush()
    // Then the timeout rule is stated
    expect(must(form, '[role="alert"]').textContent).toBe(t('harness.form.timeoutInvalid'))
    expect(transport.harnessSaves).toEqual([])
  })

  it('operator sees a create with an existing harness id refused before any save is posted', async () => {
    // Given a Host with one existing profile and one adapter
    const transport = fakeTransport({
      state: async () => ({
        ...stateOf([teamOf()]),
        harnesses: [harnessOf({ id: 'codex-cli', name: 'Codex CLI', adapter: 'codex' })],
        harnessAdapters: [harnessAdapterOf({ id: 'codex', label: 'Codex adapter', defaultCommand: 'codex' })],
      }),
      saveHarness: async draft => harnessOf({ ...draft, id: draft.id ?? 'good-id', enabled: draft.enabled ?? true }),
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    openHarnessTab(view.container)
    click(buttonByText(view.container, t('harness.add')))
    const form = must(view.container, '[data-dsh-part="harness-form"]')
    typeInto(must(form, 'input[name="name"]') as HTMLInputElement, 'Another Codex')
    // When the operator types an id an existing profile already owns
    typeInto(must(form, 'input[name="id"]') as HTMLInputElement, 'codex-cli')
    click(buttonByText(form as HTMLElement, t('form.create')))
    await flush()
    // Then the form refuses the duplicate id and posts nothing
    expect(must(form, '[role="alert"]').textContent).toBe(t('harness.form.idTaken'))
    expect(transport.harnessSaves).toEqual([])
  })

  it('operator auto-detects local CLIs, adds available ones with local auto approval and never overwrites existing profiles', async () => {
    // Given an existing local Codex profile and a Host detecting Codex, Claude and a missing Kimi CLI
    const transport = fakeTransport({
      state: async () => ({
        ...stateOf([teamOf()]),
        harnesses: [harnessOf({ id: 'codex-cli', name: 'Codex adapter', adapter: 'codex', transport: 'local' })],
        harnessAdapters: [
          harnessAdapterOf({ id: 'codex', label: 'Codex adapter', defaultCommand: 'codex' }),
          harnessAdapterOf({ id: 'claude-code', label: 'Claude Code', defaultCommand: 'claude' }),
          harnessAdapterOf({ id: 'kimi-code', label: 'Kimi Code', defaultCommand: 'kimi' }),
        ],
      }),
      discoverHarnesses: async () => [
        { adapter: 'codex', label: 'Codex adapter', command: 'codex', available: true, version: '0.9.1' },
        { adapter: 'claude-code', label: 'Claude Code', command: 'claude', available: true, version: '2.1.0' },
        { adapter: 'kimi-code', label: 'Kimi Code', command: 'kimi', available: false, error: 'the harness command could not start' },
      ],
      saveHarness: async draft => harnessOf({ ...draft, id: draft.id ?? 'claude-code', enabled: draft.enabled ?? true }),
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    openHarnessTab(view.container)
    // When the operator triggers automatic local detection and configuration
    click(buttonByText(view.container, t('harness.discover')))
    await flush()
    await flush()
    // Then only the available, unconfigured CLI is saved with local transport and automatic approval
    expect(transport.harnessDiscoveries).toBe(1)
    expect(transport.harnessSaves).toEqual([{ name: 'Claude Code', adapter: 'claude-code', command: 'claude', enabled: true, transport: 'local', permissions: 'auto' }])
    // And the panel reports what was added, kept and unavailable
    const rows = [...view.container.querySelectorAll('[data-dsh-part="harness-discovery-row"]')] as HTMLElement[]
    expect(rows.map(row => row.getAttribute('data-status'))).toEqual(['configured', 'added', 'unavailable'])
    const report = must(view.container, '[data-dsh-part="harness-discovery"]') as HTMLElement
    expect(report.textContent).toContain(t('harness.discover.configured'))
    expect(report.textContent).toContain(t('harness.discover.added'))
    expect(report.textContent).toContain(t('harness.discover.unavailable'))
    expect(report.textContent).toContain('2.1.0')
    expect(report.textContent).toContain(t('harness.discover.missingHint', { command: 'kimi' }))
    expect(report.textContent).not.toContain('ENOENT')
    // And the standing discovery rule note moves behind the card title help while missing-command status stays inline
    expect(report.textContent).not.toContain(t('harness.discover.note'))
    const discoverHelp = helpButtonFor(report, '? ' + t('harness.discover.title'))
    click(discoverHelp)
    expect(activeTooltip().textContent).toBe(t('harness.discover.note'))
    expect(report.textContent).not.toContain(t('harness.discover.note'))
    click(discoverHelp)
  })
})

describe('harness reserved tool names', () => {
  it('operator sees a reserved derived tool name refused before any save is posted', async () => {
    // Given a Host with an adapter and no harness profiles
    const transport = fakeTransport({
      state: async () => ({ ...stateOf([teamOf()]), harnesses: [], harnessAdapters: [harnessAdapterOf({ id: 'codex', label: 'Codex adapter', defaultCommand: 'codex' })] }),
      saveHarness: async draft => harnessOf({ ...draft, id: draft.id ?? 'good-id', enabled: draft.enabled ?? true }),
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    openHarnessTab(view.container)
    click(buttonByText(view.container, t('harness.add')))
    const form = must(view.container, '[data-dsh-part="harness-form"]')
    typeInto(must(form, 'input[name="name"]') as HTMLInputElement, 'Fork CLI')
    // When the operator types an id whose derived tool name is a built-in one
    typeInto(must(form, 'input[name="id"]') as HTMLInputElement, 'fork')
    click(buttonByText(form as HTMLElement, t('form.create')))
    await flush()
    // Then the form refuses the reserved name and posts nothing
    expect(must(form, '[role="alert"]').textContent).toBe(t('harness.form.idReserved'))
    expect(transport.harnessSaves).toEqual([])
  })
})

describe('squad member harness binding', () => {
  it('operator binds a harness to a member and overrides model and effort without DSH preset fields', async () => {
    // Given a squad with a preset member, a harness profile and a model catalog
    const saved: MemberDraft[] = []
    const transport = fakeTransport({
      state: async () => ({
        ...stateOf([teamOf({ members: [memberOf()] })]),
        harnesses: [harnessOf({ id: 'codex-cli', name: 'Codex CLI' })],
        models: [{ provider: 'deepseek', model: 'deepseek-v4', label: 'DeepSeek V4', efforts: ['low', 'high'] }],
        efforts: ['low', 'high'],
      }),
      harnessOptions: async () => ({ models: [{ value: 'gpt-5-codex', label: 'GPT-5 Codex', efforts: ['low', 'high'] }], efforts: ['low', 'high'], modes: [], agents: [], authMethods: [], cliProfiles: [] }),
      saveMember: async (_teamId: string, draft: MemberDraft) => {
        saved.push(draft)
        return teamOf({ members: [memberOf({ ...draft, id: 'member-1', teamId: 'team-1', createdAt: 0, updatedAt: 0 })] })
      },
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    openSquad(view.container)
    // When the operator edits the member and binds the harness
    click(buttonByText(view.container, t('member.edit')))
    const form = must(view.container, '[data-dsh-part="member-form"]')
    selectOption(must(form, 'select[name="harness"]') as HTMLSelectElement, 'codex-cli')
    // Then DSH preset fields disappear while harness model and effort override pickers render
    expect((must(form, 'select[name="model"]') as HTMLSelectElement).name).toBe('model')
    expect((must(form, 'select[name="reasoningEffort"]') as HTMLSelectElement).name).toBe('reasoningEffort')
    expect(form.querySelector('[placeholder="' + t('form.presetPlaceholder') + '"]')).toBeNull()
    // When the operator picks an override model and effort, renames and saves
    await flush()
    selectOption(must(form, 'select[name="model"]') as HTMLSelectElement, 'gpt-5-codex')
    selectOption(must(form, 'select[name="reasoningEffort"]') as HTMLSelectElement, 'high')
    typeInto(must(form, 'input') as HTMLInputElement, 'Harness Reviewer')
    click(buttonByText(form as HTMLElement, t('form.save')))
    await flush()
    // Then the draft carries the harness id plus CLI model and effort overrides
    expect(saved).toEqual([{ id: 'member-1', name: 'Harness Reviewer', harness: 'codex-cli', model: 'gpt-5-codex', reasoningEffort: 'high', brief: memberOf().brief }])
  })

  it('operator reads harness field format hints from label help triggers while derived and error hints stay inline', async () => {
    // Given a new Codex harness form with SSH hosts and no typed id yet
    const transport = fakeTransport({
      harnessOptions: async () => ({ models: [], efforts: [], modes: [], agents: [], authMethods: [], cliProfiles: [] }),
    })
    const view = mount(
      <HarnessForm
        adapters={[harnessAdapterOf({ id: 'codex', label: 'Codex adapter', defaultCommand: 'codex' })]}
        sshHosts={['local1']}
        transport={transport}
        onSaved={() => undefined}
        onCancel={() => undefined}
      />,
    )
    await flush()
    const form = must(view.container, '[data-dsh-part="harness-form"]')
    // When the form first renders, Then static format hints are absent from standing copy
    expect(form.textContent).not.toContain(t('harness.form.idHint'))
    expect(form.textContent).not.toContain(t('harness.form.profileTemplateHint'))
    expect(form.textContent).not.toContain(t('harness.form.cliProfileHint'))
    expect(form.textContent).not.toContain(t('harness.form.commandHint'))
    expect(form.textContent).not.toContain(t('harness.form.timeoutHint'))
    expect(form.textContent).not.toContain(t('harness.form.sshHint'))
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull()
    // And each moved hint trigger sits beside its field label outside label and button elements
    const commandInput = must(form, 'input[name="command"]') as HTMLInputElement
    const commandLabel = Array.from(form.querySelectorAll('label')).find(label => label.htmlFor === commandInput.id)
    expect(commandLabel?.parentElement?.querySelector('[data-help-hint]')?.getAttribute('aria-label')).toBe('? ' + t('harness.form.command'))
    // When the operator opens command, template, cli profile and timeout triggers one at a time
    const hints: Array<[string, string]> = [
      ['? ' + t('harness.form.command'), t('harness.form.commandHint')],
      ['? ' + t('harness.form.profileTemplate'), t('harness.form.profileTemplateHint')],
      ['? ' + t('harness.form.cliProfile'), t('harness.form.cliProfileHint')],
      ['? ' + t('harness.form.timeout'), t('harness.form.timeoutHint')],
    ]
    for (const [ariaLabel, expected] of hints) {
      const button = helpButtonFor(form, ariaLabel)
      click(button)
      // Then exactly one tooltip shows that hint and standing copy still omits it
      expect(activeTooltip().textContent).toBe(expected)
      expect(form.textContent).not.toContain(expected)
      click(button)
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull()
    }
    // When the operator switches to SSH transport, Then the ssh hint also lives only behind its help trigger
    selectOption(must(form, 'select[name="transport"]') as HTMLSelectElement, 'ssh')
    expect(form.textContent).not.toContain(t('harness.form.sshHint'))
    click(helpButtonFor(form, '? ' + t('harness.form.sshHost')))
    expect(activeTooltip().textContent).toBe(t('harness.form.sshHint'))
    click(helpButtonFor(form, '? ' + t('harness.form.sshHost')))
    // When the operator types a valid id, Then the derived tool name preview stays inline
    typeInto(must(form, 'input[name="id"]') as HTMLInputElement, 'codex-cli')
    expect(form.textContent).toContain(t('harness.form.idHintTool', { tool: derivedHarnessToolName('codex-cli') }))
    // When the operator types an invalid id, Then the validation error stays inline as an alert
    typeInto(must(form, 'input[name="id"]') as HTMLInputElement, 'Bad Id')
    expect(must(form, '[role="alert"]').textContent).toBe(t('harness.form.idInvalid'))
    expect(transport.harnessSaves).toEqual([])
  })

  it('operator sees settings JSON help in its label bubble unless wrapper command lock keeps the reason inline', async () => {
    // Given an antigravity form starting with its native command so JSON settings are editable
    const transport = fakeTransport({
      harnessOptions: async () => ({ models: [], efforts: [], modes: [], agents: [], authMethods: [], cliProfiles: [] }),
    })
    const view = mount(
      <HarnessForm
        harness={harnessOf({ id: 'agy', name: 'AGY', adapter: 'antigravity', command: 'agy' })}
        adapters={[harnessAdapterOf({ id: 'antigravity', label: 'Antigravity', defaultCommand: 'agy' })]}
        transport={transport}
        onSaved={() => undefined}
        onCancel={() => undefined}
      />,
    )
    await flush()
    const form = must(view.container, '[data-dsh-part="harness-form"]')
    // When settings are editable, Then settingsJsonHint is absent inline and appears in the label tooltip
    expect((must(form, 'textarea[name="settings"]') as HTMLTextAreaElement).disabled).toBe(false)
    expect(form.textContent).not.toContain(t('harness.form.settingsJsonHint'))
    const settingsHelp = helpButtonFor(form, '? ' + t('harness.form.settingsJson'))
    click(settingsHelp)
    expect(activeTooltip().textContent).toBe(t('harness.form.settingsJsonHint'))
    click(settingsHelp)
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull()
    // When the operator switches command to an agy-magpie wrapper, Then the lock reason stays inline and settings help hides
    typeInto(must(form, 'input[name="command"]') as HTMLInputElement, '/home/zcl/.local/bin/agy-magpie')
    expect((must(form, 'textarea[name="settings"]') as HTMLTextAreaElement).disabled).toBe(true)
    expect(form.textContent).toContain(t('harness.form.wrapperSettingsHint'))
    expect(form.textContent).not.toContain(t('harness.form.settingsJsonHint'))
    expect(Array.from(form.querySelectorAll('button[data-help-hint]')).some(button => button.getAttribute('aria-label') === '? ' + t('harness.form.settingsJson'))).toBe(false)
  })

  it('operator sees a harness member edit form load its harness and model override while hiding DSH preset fields', async () => {
    // Given a squad member already bound to a harness with a model override
    const member = memberOf({ harness: 'codex-cli', preset: undefined, permission: undefined, model: 'custom-codex-model' })
    const transport = fakeTransport({
      state: async () => ({ ...stateOf([teamOf({ members: [member] })]), harnesses: [harnessOf({ id: 'codex-cli', name: 'Codex CLI' })] }),
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    openSquad(view.container)
    // When the operator opens the member form
    click(buttonByText(view.container, t('member.edit')))
    const form = must(view.container, '[data-dsh-part="member-form"]')
    await flush()
    // Then the harness row and override model are selected and no DSH preset field renders
    expect((must(form, 'select[name="harness"]') as HTMLSelectElement).value).toBe('codex-cli')
    expect((must(form, 'select[name="model"]') as HTMLSelectElement).value).toBe('custom-codex-model')
    expect((must(form, 'select[name="reasoningEffort"]') as HTMLSelectElement).name).toBe('reasoningEffort')
    expect(form.querySelector('[placeholder="' + t('form.presetPlaceholder') + '"]')).toBeNull()
    expect(form.textContent).not.toContain(t('form.harnessHint'))
    click(helpButtonFor(form, '? ' + t('form.harness')))
    expect(activeTooltip().textContent).toBe(t('form.harnessHint'))
    click(helpButtonFor(form, '? ' + t('form.harness')))
  })

  it('operator sees a member card name its harness and offer no opener when the run has no session', () => {
    // Given a harness member whose latest run is a harness run without a session id
    const opened: string[] = []
    const member = memberOf({ harness: 'codex-cli', preset: undefined, permission: undefined, model: undefined })
    const run = runOf({ sessionId: undefined, harness: 'codex-cli', status: 'running' })
    // When the card renders
    const view = mount(
      <MemberCard
        member={member}
        run={run}
        busy={false}
        notice={undefined}
        harnesses={[harnessOf({ id: 'codex-cli', name: 'Codex CLI' })]}
        onRun={() => {}}
        onOpenSession={(sessionId: string) => { opened.push(sessionId) }}
        onEdit={() => {}}
        onDelete={() => {}}
      />,
    )
    const card = must(view.container, '[data-dsh-part="member-card"]') as HTMLElement
    // Then the harness line replaces the preset pins, no opener renders, and the harness notice explains why
    must(card, '[data-dsh-part="member-harness"]')
    expect(card.textContent).toContain(t('member.harness'))
    expect(card.textContent).toContain('Codex CLI')
    expect(card.textContent).not.toContain(t('member.preset'))
    expect(card.textContent).toContain(t('member.harnessRunNotice', { harness: 'Codex CLI' }))
    expect(buttonByText(card, t('member.runAgain')).tagName).toBe('BUTTON')
    expect(card.textContent).not.toContain(t('member.openSession'))
    expect(opened).toEqual([])
  })

  it('operator sees a harness run answer with the harness notice instead of a session id', async () => {
    // Given a squad with a harness member and a Host that records a harness run with no session
    let runs: RunRecord[] = []
    const member = memberOf({ harness: 'codex-cli', preset: undefined, permission: undefined, model: undefined })
    const transport = fakeTransport({
      state: async () => ({
        ...stateOf([teamOf({ members: [member] })], runs),
        harnesses: [harnessOf({ id: 'codex-cli', name: 'Codex CLI' })],
      }),
      run: async (teamId: string, memberId: string) => {
        const run = runOf({ id: 'run-harness', teamId, memberId, sessionId: undefined, harness: 'codex-cli' })
        runs = [run]
        return run
      },
    })
    const view = mount(<AgentsPage transport={transport} openSession={() => { throw new Error('must not open a harness session') }} />)
    await flush()
    openSquad(view.container)
    // When the operator runs the harness member
    click(buttonByText(view.container, t('member.run')))
    await flush()
    // Then the card reports the harness run and offers no opener
    const card = must(view.container, '[data-dsh-part="member-card"]') as HTMLElement
    expect(card.textContent).toContain(t('member.harnessRunStarted', { harness: 'codex-cli' }))
    expect(card.textContent).toContain(t('member.harnessRunNotice', { harness: 'Codex CLI' }))
    expect(card.textContent).not.toContain(t('member.openSession'))
  })

  it('operator sees a harness run in the history badged and named without an open-session action', () => {
    // Given a squad member bound to a harness and a settled harness run with no session
    const member = memberOf({ harness: 'codex-cli', preset: undefined, permission: undefined, model: undefined })
    const team = teamOf({ members: [member] })
    const run = runOf({ id: 'run-harness', sessionId: undefined, harness: 'codex-cli', status: 'settled' })
    // When the history renders
    const view = mount(
      <RunHistory
        team={team}
        runs={[run]}
        harnesses={[harnessOf({ id: 'codex-cli', name: 'Codex CLI' })]}
        openSession={() => { throw new Error('must not open a harness session') }}
      />,
    )
    // Then the row badges the harness, names the profile and shows no opener
    const row = must(view.container, '[data-dsh-variant="member-run"]') as HTMLElement
    expect(row.textContent).toContain(t('squad.kind.harness'))
    expect(row.textContent).toContain('Codex CLI')
    expect(row.querySelector('button')).toBeNull()
    expect(row.textContent).not.toContain(t('member.openSession'))
  })
})

describe('the harness transport', () => {
  it('operator sees the browser half post each harness route with its exact body and read the probe version', async () => {
    // Given a fetch that records each request and answers by route
    const seen: Array<{ url: string; body: unknown }> = []
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      seen.push({ url: String(input), body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) })
      if (String(input).endsWith('harness/delete')) return new Response(JSON.stringify({ ok: true }), { status: 200 })
      if (String(input).endsWith('harness/discover')) return new Response(JSON.stringify({ candidates: [{ adapter: 'codex', label: 'Codex', command: 'codex', available: true, version: '1.0.0' }] }), { status: 200 })
      if (String(input).endsWith('harness/probe')) return new Response(JSON.stringify({ version: '1.0.0' }), { status: 200 })
      return new Response(JSON.stringify({ harness: harnessOf({ id: 'codex-cli', name: 'Codex CLI', adapter: 'codex' }) }), { status: 200 })
    }) as unknown as typeof fetch
    const transport = createAgentsTransport(fetchImpl)
    // When each harness route is called
    const profile = await transport.saveHarness({ name: 'Codex CLI', adapter: 'codex', transport: 'local' })
    await transport.deleteHarness('codex-cli')
    const version = await transport.probeHarness('codex-cli')
    const candidates = await transport.discoverHarnesses()
    // Then each request carries its exact body and the results come back
    expect(seen).toEqual([
      { url: 'dsh-agents/api/harness', body: { harness: { name: 'Codex CLI', adapter: 'codex', transport: 'local' } } },
      { url: 'dsh-agents/api/harness/delete', body: { harnessId: 'codex-cli', confirm: true } },
      { url: 'dsh-agents/api/harness/probe', body: { harnessId: 'codex-cli' } },
      { url: 'dsh-agents/api/harness/discover', body: undefined },
    ])
    expect(profile.id).toBe('codex-cli')
    expect(version).toBe('1.0.0')
    expect(candidates).toEqual([{ adapter: 'codex', label: 'Codex', command: 'codex', available: true, version: '1.0.0' }])
  })
})
