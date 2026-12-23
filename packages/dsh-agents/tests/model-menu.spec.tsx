// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentModelMenuEntry, AgentModelMenuPane, AGENT_MODEL_PANE_KEY, buildAgentMenuSections, mirrorLabelText, registerAgentModelMenu } from '../src/client/model-menu.tsx'
import { createAgentTargetStore, createMirrorBridge } from '../src/client/native-mirror.ts'
import { createMentionStateCache } from '../src/client/agent-mention.ts'
import { createSessionFaces } from '../src/client/session-faces.ts'
import { t } from '../src/client/locales.ts'
import type { AgentsStateView, NativeMirrorStatusView } from '../src/protocol.ts'
import { arb, forAll } from '../../../shared/testing/pbt.ts'
import { fakeTransport, harnessAdapterOf, harnessOf, memberOf, stateOf, teamOf } from './agents-fixtures.ts'
import { click, flush, mount, typeInto, unmountAll } from './render.tsx'

afterEach(() => { unmountAll() })

function rosterState(): AgentsStateView {
  const teamA = teamOf({
    id: 'team-a',
    name: '发布小队',
    leadPreset: 'liangshen',
    members: [
      memberOf({ id: 'm-fact', teamId: 'team-a', name: '事实审查', preset: 'liangshen' }),
      memberOf({ id: 'm-ext', teamId: 'team-a', name: '外部审查', preset: undefined, harness: 'claude' }),
    ],
  })
  const teamB = teamOf({ id: 'team-b', name: '协作反馈', members: [memberOf({ id: 'm-lark', teamId: 'team-b', name: 'lark协作agent', preset: 'liangshen' })] })
  return {
    ...stateOf([teamA, teamB]),
    harnesses: [
      harnessOf({ id: 'claude', name: 'Claude', adapter: 'claude-code', enabled: true }),
      harnessOf({ id: 'off', name: 'DisabledCLI', adapter: 'codex', enabled: false }),
    ],
    harnessAdapters: [
      harnessAdapterOf({ id: 'claude-code', label: 'Claude Code' }),
      harnessAdapterOf({ id: 'codex', label: 'Codex CLI' }),
    ],
  }
}

describe('agent model menu', () => {
  it('user sees squads, per-team members and enabled harnesses in sections, with disabled harnesses omitted', () => {
    // Given a configured roster containing two squads and one disabled harness
    const state = rosterState()
    // When sections are built with an empty query
    const sections = buildAgentMenuSections(state, '')
    // Then squads, team member groups and enabled harnesses appear and the disabled harness is absent
    expect(sections.map(section => section.title)).toEqual(['小队', '发布小队', '协作反馈', 'Harness'])
    const harnessSection = sections.find(section => section.key === 'harnesses')!
    expect(harnessSection.items.map(item => item.label)).toEqual(['Claude'])
    const memberItems = sections.find(section => section.key === 'members:team-a')!.items
    expect(memberItems.map(item => ({ label: item.label, caption: item.caption }))).toEqual([
      { label: '事实审查', caption: 'liangshen' },
      { label: '外部审查', caption: 'Claude Code' },
    ])
  })

  it('user searching the model menu filters by member name, squad name or harness adapter label', () => {
    // Given the configured roster
    const state = rosterState()
    // When the operator searches by adapter label and then by member name
    const byAdapter = buildAgentMenuSections(state, 'claude code')
    const byMember = buildAgentMenuSections(state, 'lark')
    const empty = buildAgentMenuSections(state, '不存在的名字')
    // Then matching sections stay and non-matching ones disappear
    expect(byAdapter.map(section => section.key)).toEqual(['members:team-a', 'harnesses'])
    expect(byMember).toHaveLength(1)
    expect(byMember[0]?.items.map(item => item.label)).toEqual(['lark协作agent'])
    expect(empty).toEqual([])
  })

  it('user clicking the model menu entry drills into the agents detail pane', async () => {
    // Given a configured roster and an entry with an openPane callback
    const opened: Array<{ key: string; title: string }> = []
    const cache = createMentionStateCache()
    cache.set(rosterState())
    const view = mount(<AgentModelMenuEntry openPane={pane => opened.push(pane)} cache={cache} transport={fakeTransport({})} />)
    await flush()
    // When the row is clicked
    const button = view.container.querySelector('button[data-model-menu-pane]') as HTMLButtonElement
    click(button)
    // Then it opens the keyed agents pane whose data attribute matches the pane key
    expect(button.getAttribute('data-model-menu-pane')).toBe(AGENT_MODEL_PANE_KEY)
    expect(opened).toEqual([{ key: AGENT_MODEL_PANE_KEY, title: t('modelMenu.title') }])
  })

  it('user sees no model menu entry while no squad or enabled harness exists, and it reappears with fresh state', async () => {
    // Given a cache with no squad and only a disabled Harness, When a populated roster replaces it and the empty state returns, Then the keyed menu entry appears only for the populated roster.
    const cache = createMentionStateCache()
    const empty: AgentsStateView = { ...stateOf([]), harnesses: [harnessOf({ id: 'off', name: 'DisabledCLI', adapter: 'codex', enabled: false })] }
    const transport = fakeTransport({ state: async () => empty })
    const view = mount(<AgentModelMenuEntry cache={cache} transport={transport} />)
    await flush()
    expect(view.container.querySelector('button[data-model-menu-pane]')).toBeNull()
    act(() => { cache.set(rosterState()) })
    await flush()
    expect(view.container.querySelector('button[data-model-menu-pane]')?.getAttribute('data-model-menu-pane')).toBe(AGENT_MODEL_PANE_KEY)
    act(() => { cache.set(empty) })
    await flush()
    expect(view.container.querySelector('button[data-model-menu-pane]')).toBeNull()
  })

  it('user selecting a harness row in the model menu launches and opens a native session and closes the menu', async () => {
    // Given a pane with roster state, a mirror bridge and a session opener
    const state = rosterState()
    const transport = fakeTransport({
      state: async () => state,
      nativeLaunch: async () => ({ sessionId: 'mirror-opened-1', mirror: true }),
    })
    const faces = createSessionFaces()
    const openedSessions: string[] = []
    faces.offerOpener((sessionId) => { openedSessions.push(sessionId) })
    const bridge = createMirrorBridge()
    const events: string[] = []
    const view = mount(
      <AgentModelMenuPane
        sessionId="hero-draft-1"
        transport={transport}
        faces={faces}
        cache={createMentionStateCache()}
        bridge={bridge}
        dismiss={() => { events.push('dismiss') }}
        getCwd={() => '/current/workspace'}
      />,
    )
    await flush()
    // When the operator filters by Claude and clicks the Claude harness row
    const input = view.container.querySelector('input[role="searchbox"]') as HTMLInputElement
    typeInto(input, 'Claude')
    const row = view.container.querySelector('button[data-target-key="harness:claude"]') as HTMLButtonElement
    expect(row.getAttribute('data-target-key')).toBe('harness:claude')
    click(row)
    await flush()
    // Then native launch ran in the current cwd, bridge learned the mirror id, and menu dismissed before opening
    expect(transport.nativeLaunches).toEqual([{ target: { kind: 'harness', harnessId: 'claude' }, cwd: '/current/workspace' }])
    expect(transport.harnessRunRequests).toEqual([])
    expect(bridge.isMirrorSessionId('mirror-opened-1')).toBe(true)
    expect(openedSessions).toEqual(['mirror-opened-1'])
    expect(events).toEqual(['dismiss'])
  })

  it('user selecting a squad member row launches that member and reports failures without navigating when refused', async () => {
    // Given a pane whose native launch refuses on the first attempt
    const state = rosterState()
    let failNext = true
    const transport = fakeTransport({
      state: async () => state,
      nativeLaunch: async () => {
        if (failNext) throw new Error('预设不可用')
        return { sessionId: 'dsh-member-session', mirror: false }
      },
    })
    const faces = createSessionFaces()
    const openedSessions: string[] = []
    faces.offerOpener((sessionId) => { openedSessions.push(sessionId) })
    const failures: string[] = []
    let dismissed = 0
    const view = mount(
      <AgentModelMenuPane
        transport={transport}
        faces={faces}
        cache={createMentionStateCache()}
        bridge={createMirrorBridge()}
        reportFailure={(message) => { failures.push(message) }}
        dismiss={() => { dismissed += 1 }}
      />,
    )
    await flush()
    const row = view.container.querySelector('button[data-target-key="member:m-fact"]') as HTMLButtonElement
    // When the operator clicks the member and the host refuses
    click(row)
    await flush()
    // Then no session is opened, failure is reported, and a later retry can succeed
    expect(failures).toEqual(['预设不可用'])
    expect(dismissed).toBe(0)
    expect(openedSessions).toEqual([])
    failNext = false
    click(row)
    await flush()
    expect(openedSessions).toEqual(['dsh-member-session'])
    expect(dismissed).toBe(1)
    expect(transport.nativeLaunches[1]).toEqual({ target: { kind: 'member', teamId: 'team-a', memberId: 'm-fact' } })
  })

  it('user clicking a target on the home session binds it locally and stays in the current input box', async () => {
    // Given a menu pane mounted for the home session with a shared target store
    const targets = createAgentTargetStore()
    const transport = fakeTransport({ state: async () => rosterState() })
    const faces = createSessionFaces()
    const openedSessions: string[] = []
    faces.offerOpener((sessionId) => { openedSessions.push(sessionId) })
    const events: string[] = []
    const view = mount(
      <AgentModelMenuPane
        sessionId="hero-draft-1"
        transport={transport}
        faces={faces}
        cache={createMentionStateCache()}
        bridge={createMirrorBridge()}
        targets={targets}
        dismiss={() => { events.push('dismiss') }}
      />,
    )
    await flush()
    // When clicking Claude in the menu, Then only target binding and dismiss happen without launch or navigation
    click(view.container.querySelector('button[data-target-key="harness:claude"]') as HTMLButtonElement)
    expect(targets.get('hero-draft-1')).toEqual({ target: { kind: 'harness', harnessId: 'claude' }, label: 'Claude' })
    expect(events).toEqual(['dismiss'])
    expect(openedSessions).toEqual([])
    expect(transport.nativeLaunches).toEqual([])
  })

  it('operator registering the model menu contributes one list option and one keyed pane and releases both on dispose', () => {
    // Given a slot registry that records injected seats and disposers
    const injected: string[] = []
    const registered: Array<Record<string, unknown>> = []
    let released = 0
    const slots = {
      inject(name: string, callback: () => () => void) {
        injected.push(name)
        const dispose = callback()
        return () => { released += 1; dispose() }
      },
      register(options: Record<string, unknown>) {
        registered.push(options)
        return () => {}
      },
    }
    const ctx = { slots, get: () => undefined } as never
    // When the menu registers and disposes
    const dispose = registerAgentModelMenu(ctx, {
      transport: fakeTransport({}),
      faces: createSessionFaces(),
      cache: createMentionStateCache(),
      bridge: createMirrorBridge(),
    })
    // Then both model-menu seats are contributed with matching pane identifiers
    expect(injected).toEqual(['conversation.input.model.options', 'conversation.input.model.pane', 'conversation.input.model.label'])
    expect(registered.map(entry => entry.name)).toEqual(['conversation.input.model.options', 'conversation.input.model.pane', 'conversation.input.model.label'])
    expect(registered[1]?.key).toBe(AGENT_MODEL_PANE_KEY)
    // When disposed, both seats release their registrations
    dispose()
    expect(released).toBe(3)
  })
})

const LABEL_PBT_SEED = 0x91d1001
const LABEL_PBT_RUNS = 400

function labelOptionSet(models: Array<{ value: string; label: string }>): NonNullable<NativeMirrorStatusView['options']> {
  return { models, efforts: [], modes: [], agents: [], authMethods: [], cliProfiles: [] }
}

function labelViewOf(overrides: Partial<NativeMirrorStatusView>): NativeMirrorStatusView {
  return { localSessionId: 's-label', title: 'Label', status: 'idle', running: false, profileName: 'Harness', ...overrides }
}

function referenceModelLabel(view: NativeMirrorStatusView): string {
  const modelId = (view.model ?? '').trim()
  if (modelId === '') return ''
  const hit = (view.options?.models ?? []).find(item => item.value === modelId)
  return hit === undefined ? modelId : hit.label
}

function referenceMirrorLabel(view: NativeMirrorStatusView): string {
  const head = view.profileName === '' ? 'Harness' : view.profileName
  const modelLabel = referenceModelLabel(view)
  const effort = (view.reasoningEffort ?? '').trim()
  const segments: string[] = [head]
  if (modelLabel !== '' && modelLabel.toLowerCase() !== head.toLowerCase()) segments.push(modelLabel)
  if (effort !== '' && !modelLabel.toLowerCase().includes(effort.toLowerCase())) segments.push(effort)
  return segments.join(' · ')
}

const labelViewArb = arb.map(
  arb.record({
    profileName: arb.constantFrom('', 'Harness', 'harness', 'Claude', 'claude', 'KIMI', 'Kimi', '  Kimi  ', '  ', 'High', ' · ', '发布助手'),
    model: arb.oneOf(arb.constantFrom(undefined), arb.constantFrom('', '   ', 'm1', ' m1 ', 'claude-sonnet', 'CLAUDE-SONNET', 'Claude', 'harness', 'HARNESS', 'k2', 'unlisted-model')),
    effort: arb.oneOf(arb.constantFrom(undefined), arb.constantFrom('', '  ', 'high', 'HIGH', ' high ', 'low', 'medium', 'Claude', 'm1', 'ha')),
    models: arb.oneOf(
      arb.constantFrom(undefined),
      arb.array(
        arb.record({
          value: arb.constantFrom('m1', ' m1 ', 'claude-sonnet', 'CLAUDE-SONNET', 'Claude', 'harness', 'k2', 'unlisted-model', ''),
          label: arb.constantFrom('', 'Claude', 'claude', 'CLAUDE', 'Harness', 'harness', 'Kimi', 'Claude High', 'high', 'k2', 'm1', '发布模型'),
        }),
        0,
        5,
      ),
    ),
  }),
  (raw): NativeMirrorStatusView => ({
    localSessionId: 's-label-pbt',
    title: 'Label PBT',
    status: 'idle',
    running: false,
    profileName: raw.profileName,
    ...(raw.model === undefined ? {} : { model: raw.model }),
    ...(raw.effort === undefined ? {} : { reasoningEffort: raw.effort }),
    ...(raw.models === undefined ? {} : { options: labelOptionSet(raw.models) }),
  }),
)

describe('mirror label text composition (D91-1)', () => {
  it('user sees mirror label keeping profile name with matched catalog label and case-insensitive dedup rules', () => {
    // Given a fixed-seed finite-domain generator and a local string equality oracle
    const oracleMatches = (got: string, expected: string): boolean => got === expected
    let catalogMatches = 0
    let modelHeadDedups = 0
    let effortSubstringDedups = 0
    let emptyProfileDefaults = 0
    const catalogWitness = labelViewOf({
      profileName: 'Kimi CLI',
      model: ' k2 ',
      reasoningEffort: ' high ',
      options: labelOptionSet([{ value: 'k2', label: 'K2 Thinking High' }]),
    })
    const fallbackWitness = labelViewOf({
      profileName: '',
      model: 'h-1',
      reasoningEffort: 'low',
      options: labelOptionSet([{ value: 'h-1', label: 'harness' }]),
    })
    const dedupWitness = labelViewOf({ profileName: 'Kimi', model: 'm1', options: labelOptionSet([{ value: 'm1', label: 'kimi' }]) })
    const effortCaseWitness = labelViewOf({
      profileName: 'Coder',
      model: 'm1',
      reasoningEffort: 'high',
      options: labelOptionSet([{ value: 'm1', label: 'Claude-High' }]),
    })

    // When mirrorLabelText runs on the fixed-seed property and on rule witnesses
    const report = forAll(labelViewArb, (view) => {
      const modelLabel = referenceModelLabel(view)
      const effort = (view.reasoningEffort ?? '').trim()
      const head = view.profileName === '' ? 'Harness' : view.profileName
      if (view.profileName === '') emptyProfileDefaults += 1
      const trimmedModel = (view.model ?? '').trim()
      if (trimmedModel !== '' && (view.options?.models ?? []).some(item => item.value === trimmedModel)) catalogMatches += 1
      if (modelLabel !== '' && modelLabel.toLowerCase() === head.toLowerCase()) modelHeadDedups += 1
      if (effort !== '' && modelLabel.toLowerCase().includes(effort.toLowerCase())) effortSubstringDedups += 1
      const expected = referenceMirrorLabel(view)
      const got = mirrorLabelText(view)
      expect(oracleMatches(got, expected)).toBe(true)
      expect(got === head || got.startsWith(head + ' · ')).toBe(true)
      return true
    }, { seed: LABEL_PBT_SEED, runs: LABEL_PBT_RUNS })
    const catalogGot = mirrorLabelText(catalogWitness)
    const fallbackGot = mirrorLabelText(fallbackWitness)
    const dedupGot = mirrorLabelText(dedupWitness)
    const effortCaseGot = mirrorLabelText(effortCaseWitness)

    // Then real labels match the oracle and dropping profile or misapplying dedup/case rules fails it
    expect(report.passed).toBe(LABEL_PBT_RUNS)
    expect(report.seed).toBe(LABEL_PBT_SEED)
    expect(catalogMatches).toBeGreaterThan(0)
    expect(modelHeadDedups).toBeGreaterThan(0)
    expect(effortSubstringDedups).toBeGreaterThan(0)
    expect(emptyProfileDefaults).toBeGreaterThan(0)
    expect(catalogGot).toBe('Kimi CLI · K2 Thinking High')
    expect(fallbackGot).toBe('Harness · low')
    expect(dedupGot).toBe('Kimi')
    expect(effortCaseGot).toBe('Coder · Claude-High')
    expect(oracleMatches(catalogGot, referenceMirrorLabel(catalogWitness))).toBe(true)
    expect(oracleMatches(fallbackGot, referenceMirrorLabel(fallbackWitness))).toBe(true)

    const mutantDropProfileName = (view: NativeMirrorStatusView): string => {
      const modelLabel = referenceModelLabel(view)
      const effort = (view.reasoningEffort ?? '').trim()
      const segments: string[] = []
      if (modelLabel !== '') segments.push(modelLabel)
      if (effort !== '' && !modelLabel.toLowerCase().includes(effort.toLowerCase())) segments.push(effort)
      return segments.join(' · ')
    }
    const mutantCaseSensitiveModelDedup = (view: NativeMirrorStatusView): string => {
      const head = view.profileName === '' ? 'Harness' : view.profileName
      const modelLabel = referenceModelLabel(view)
      const effort = (view.reasoningEffort ?? '').trim()
      const segments: string[] = [head]
      if (modelLabel !== '' && modelLabel !== head) segments.push(modelLabel)
      if (effort !== '' && !modelLabel.toLowerCase().includes(effort.toLowerCase())) segments.push(effort)
      return segments.join(' · ')
    }
    const mutantCaseSensitiveEffortDedup = (view: NativeMirrorStatusView): string => {
      const head = view.profileName === '' ? 'Harness' : view.profileName
      const modelLabel = referenceModelLabel(view)
      const effort = (view.reasoningEffort ?? '').trim()
      const segments: string[] = [head]
      if (modelLabel !== '' && modelLabel.toLowerCase() !== head.toLowerCase()) segments.push(modelLabel)
      if (effort !== '' && !modelLabel.includes(effort)) segments.push(effort)
      return segments.join(' · ')
    }
    const mutantIgnoreCatalogLabel = (view: NativeMirrorStatusView): string => {
      const head = view.profileName === '' ? 'Harness' : view.profileName
      const rawModel = (view.model ?? '').trim()
      const effort = (view.reasoningEffort ?? '').trim()
      const segments: string[] = [head]
      if (rawModel !== '' && rawModel.toLowerCase() !== head.toLowerCase()) segments.push(rawModel)
      if (effort !== '' && !rawModel.toLowerCase().includes(effort.toLowerCase())) segments.push(effort)
      return segments.join(' · ')
    }

    expect(mutantDropProfileName(catalogWitness)).toBe('K2 Thinking High')
    expect(oracleMatches(mutantDropProfileName(catalogWitness), referenceMirrorLabel(catalogWitness))).toBe(false)
    expect(mutantCaseSensitiveModelDedup(dedupWitness)).toBe('Kimi · kimi')
    expect(oracleMatches(mutantCaseSensitiveModelDedup(dedupWitness), 'Kimi')).toBe(false)
    expect(mutantCaseSensitiveEffortDedup(effortCaseWitness)).toBe('Coder · Claude-High · high')
    expect(oracleMatches(mutantCaseSensitiveEffortDedup(effortCaseWitness), 'Coder · Claude-High')).toBe(false)
    expect(mutantIgnoreCatalogLabel(catalogWitness)).toBe('Kimi CLI · k2 · high')
    expect(oracleMatches(mutantIgnoreCatalogLabel(catalogWitness), referenceMirrorLabel(catalogWitness))).toBe(false)
  })
})
