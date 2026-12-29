import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentProvider } from '@deepseek-ai/dsh-subagent'
import { isAgentsError } from '../src/core/errors.ts'
import { AgentsDelegationRuntime, type DelegationSubagentsFace, type HarnessDelegateStarter } from '../src/host/delegation.ts'
import type { HarnessHostFace } from '../src/host/harness-service.ts'
import { MemberSessionBindings, memberBriefFor } from '../src/host/member-prompt.ts'
import { briefSummary, teamAgentsContextText, type TeamHarnessInfo } from '../src/host/squad.ts'
import { delegatePromptText, memberTargetHandle, resolveDelegateTarget, type DelegateTargetView } from '../src/host/team-delegate.ts'
import type { HarnessProfile, MemberDefinition, TeamDefinition } from '../src/protocol.ts'
import { fakeProfile } from './harness-helpers.ts'

const NOW = 1_700_000_000_000

function memberOf(overrides: Partial<MemberDefinition> = {}): MemberDefinition {
  return {
    id: 'member-1',
    teamId: 'team-1',
    name: 'Scout',
    preset: 'xundong',
    permission: 'read-only',
    model: 'deepseek/deepseek-v4',
    reasoningEffort: 'high',
    brief: 'Reads the diff\nand names the risky parts',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

function teamOf(overrides: Partial<TeamDefinition> = {}): TeamDefinition {
  return {
    id: 'team-1',
    name: 'Research',
    createdAt: NOW,
    updatedAt: NOW,
    members: [memberOf()],
    ...overrides,
  }
}

function harnessFace(profiles: readonly HarnessProfile[], adapters: Record<string, string> = { 'claude-code': 'Claude Code' }): HarnessHostFace {
  return {
    profiles: () => [...profiles],
    get: (id: string) => profiles.find(profile => profile.id === id),
    adapterLabel: (adapter: string) => adapters[adapter],
    toolNameFor: (profile: HarnessProfile) => 'subagent_' + profile.id.replace(/-/gu, '_'),
  } as unknown as HarnessHostFace
}

const SPAWN_CAPABILITIES = { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true }

function spawnProvider(overrides: Partial<SubagentProvider> = {}): SubagentProvider {
  return {
    name: 'spawn',
    capabilities: SPAWN_CAPABILITIES,
    inheritsParentContext: false,
    continuable: true,
    ...overrides,
  }
}

function fakeSubagents(provider: SubagentProvider | undefined, failStart = false) {
  const calls: Array<Parameters<DelegationSubagentsFace['startActivation']>[0]> = []
  const face: DelegationSubagentsFace = {
    async startActivation(spec) {
      calls.push(spec)
      if (failStart) throw new Error('spawn failed')
      return {
        name: spec.name ?? 'agent-1',
        ...(spec.childId === undefined ? {} : { childId: spec.childId }),
      }
    },
    getProvider: (name: string) => (name === 'spawn' ? provider : undefined),
    resolveMaxDepth: () => 1,
  }
  return { face, calls }
}

function fakeStarter() {
  const calls: Array<{ profile: HarnessProfile; request: { description: string; name?: string; prompt: string }; exec: { parent: Agent; signal: AbortSignal; callId?: string } }> = []
  const starter: HarnessDelegateStarter = {
    async startForTool(profile, request, exec) {
      calls.push({ profile, request, exec })
      return { name: request.name ?? 'harness-1' }
    },
  }
  return { starter, calls }
}

function buildRuntime(options: {
  teams?: readonly TeamDefinition[]
  profiles?: readonly HarnessProfile[]
  adapters?: Record<string, string>
  provider?: SubagentProvider | undefined
  starter?: HarnessDelegateStarter | undefined
  resolvePreset?: (preset: string) => Promise<string | undefined>
  bindMemberSession?: (binding: { sessionId: string; teamId: string; memberId: string }) => () => void
  newSessionId?: () => string
  failStart?: boolean
} = {}) {
  const subagents = fakeSubagents('provider' in options ? options.provider : spawnProvider(), options.failStart === true)
  const harness = options.profiles === undefined ? undefined : harnessFace(options.profiles, options.adapters)
  const starter = 'starter' in options ? options.starter : fakeStarter().starter
  const runtime = new AgentsDelegationRuntime({
    view: () => ({ teams: options.teams ?? [teamOf()] }),
    ...(harness === undefined ? {} : { harness: () => harness }),
    ...(starter === undefined ? {} : { harnessStarter: () => starter }),
    subagents: () => subagents.face,
    ...(options.resolvePreset === undefined ? {} : { resolvePreset: options.resolvePreset }),
    ...(options.bindMemberSession === undefined ? {} : { bindMemberSession: options.bindMemberSession }),
    ...(options.newSessionId === undefined ? {} : { newSessionId: options.newSessionId }),
    providerName: 'spawn',
  })
  return { runtime, subagents }
}

const parent = { id: 'parent-session' } as unknown as Agent
const signal = new AbortController().signal

async function codeOf(action: () => Promise<unknown>): Promise<string> {
  return action().then(() => 'no-error', (error: unknown) => {
    if (isAgentsError(error)) return error.code
    throw error
  })
}

describe('delegate target resolution', () => {
  it('operator resolves a unique member name, member id and squad/member handle', () => {
    // Given one squad with one member, When each supported member target form is resolved, Then every form names the same member.
    const view: DelegateTargetView = { teams: [teamOf()], harnesses: [] }
    for (const target of ['Scout', 'member-1', 'Research / Scout', 'team-1 / member-1']) {
      expect(resolveDelegateTarget(target, view)).toMatchObject({ kind: 'member', member: { id: 'member-1' }, team: { id: 'team-1' } })
    }
  })

  it('operator gets an explicit harness target by id prefix, id or unique profile name', () => {
    // Given one enabled harness profile, When each harness target form is resolved, Then every form names that profile.
    const profile = fakeProfile({ id: 'claude', name: 'Claude' })
    const view: DelegateTargetView = { teams: [], harnesses: [profile] }
    for (const target of ['harness:claude', 'claude', 'Claude']) {
      expect(resolveDelegateTarget(target, view)).toMatchObject({ kind: 'harness', profile: { id: 'claude' } })
    }
  })

  it('operator resolving a duplicate member name is told the ambiguous target and the qualified handles', () => {
    // Given two squads sharing a member name and a squad name, When the bare member name is used, Then it is refused as ambiguous and each generated handle resolves its own member.
    const first = teamOf({ id: 'team-a', name: 'Research', members: [memberOf({ id: 'member-a', teamId: 'team-a' })] })
    const second = teamOf({ id: 'team-b', name: 'Research', members: [memberOf({ id: 'member-b', teamId: 'team-b' })] })
    const view: DelegateTargetView = { teams: [first, second], harnesses: [] }
    expect(() => resolveDelegateTarget('Scout', view)).toThrow(/ambiguous/)
    expect(memberTargetHandle(first, first.members[0] as MemberDefinition, view)).toBe('team-a / member-a')
    expect(memberTargetHandle(second, second.members[0] as MemberDefinition, view)).toBe('team-b / member-b')
    expect(resolveDelegateTarget('team-a / member-a', view)).toMatchObject({ kind: 'member', member: { id: 'member-a' } })
    expect(resolveDelegateTarget('team-b / member-b', view)).toMatchObject({ kind: 'member', member: { id: 'member-b' } })
  })

  it('operator naming no matching member or harness is refused with the available target guidance', async () => {
    // Given one squad and one harness, When an unknown target is used, Then it is refused; a missing explicit harness answer harness-not-found and a blank target is invalid.
    const view: DelegateTargetView = { teams: [teamOf()], harnesses: [fakeProfile({ id: 'claude', name: 'Claude' })] }
    expect(() => resolveDelegateTarget('ghost', view)).toThrow(/no squad member or harness profile matches/)
    await expect(codeOf(() => Promise.resolve().then(() => resolveDelegateTarget('harness:ghost', view)))).resolves.toBe('harness-not-found')
    await expect(codeOf(() => Promise.resolve().then(() => resolveDelegateTarget('   ', view)))).resolves.toBe('invalid-request')
  })
})

describe('delegate prompt and roster summary', () => {
  it('operator gets the member brief verbatim ahead of the concrete task, and only the task without a brief', () => {
    // Given a member brief and a task, When the delegate prompt is composed, Then the brief opens the prompt and the task follows after one blank line.
    expect(delegatePromptText('  Reads the diff  ', '  Review it  ')).toBe('Reads the diff\n\nReview it')
    expect(delegatePromptText(undefined, 'Review it')).toBe('Review it')
    expect(delegatePromptText('   ', 'Review it')).toBe('Review it')
  })

  it('operator sees a bounded one-line brief summary in the roster while the full brief stays on the member', () => {
    // Given a long multi-line brief, When the summary is rendered, Then it is one line of at most the roster cap and the full text is not repeated.
    const long = 'a'.repeat(400) + '\nsecond line'
    const summary = briefSummary(long)
    expect(summary.length).toBeLessThanOrEqual(160)
    expect(summary.endsWith('...')).toBe(true)
    expect(briefSummary(undefined)).toBe('none')
    expect(briefSummary('  one\n two  ')).toBe('one two')
  })

  it('operator sees every squad member and every enabled standalone harness with exact targets and runtime limits', () => {
    // Given a squad with a DSH member and a harness member plus one standalone harness, When the Team roster renders, Then all three targets appear with the Team membership limits.
    const team = teamOf({
      name: 'Research',
      description: 'Researches the repo',
      members: [
        memberOf({ id: 'm1', name: 'Scout', brief: 'Reads the diff' }),
        memberOf({ id: 'm2', name: 'Claude helper', harness: 'claude-code', preset: undefined, permission: undefined, model: undefined, reasoningEffort: undefined, brief: 'Reviews the patch' }),
      ],
    })
    const profiles = [
      fakeProfile({ id: 'claude-code', name: 'Claude', adapter: 'claude-code' }),
      fakeProfile({ id: 'codex', name: 'Codex', adapter: 'codex', description: 'Second harness' }),
      fakeProfile({ id: 'off', name: 'Off', adapter: 'claude-code', enabled: false }),
    ]
    const info: TeamHarnessInfo[] = profiles.map(profile => ({
      id: profile.id,
      name: profile.name,
      toolName: 'subagent_' + profile.id.replace(/-/gu, '_'),
      adapterLabel: profile.adapter,
      enabled: profile.enabled,
      callable: profile.enabled,
      transport: profile.transport,
      ...(profile.description === undefined ? {} : { description: profile.description }),
    }))
    const text = teamAgentsContextText({ teams: [team], runs: [] }, info)
    expect(text).toContain('Agent Teams is enabled in this session')
    expect(text).toContain('target "Research / Scout" | DSH | preset xundong | model deepseek/deepseek-v4 | permission read-only (inherited from you) | brief: Reads the diff')
    expect(text).toContain('target "Research / Claude helper" | harness Claude (claude-code) | brief: Reviews the patch')
    expect(text).toContain('target "harness:codex" | Codex (codex, local) | Second harness')
    expect(text).not.toContain('harness:claude-code" | Claude')
    expect(text).not.toContain('harness:off')
    expect(text).toContain('do not appear in list_agents')
  })

  it('operator with no squad members and no enabled harness gets no Team roster text', () => {
    // Given no callable target, When the Team roster renders, Then it contributes nothing instead of a header without content.
    expect(teamAgentsContextText({ teams: [teamOf({ members: [] })], runs: [] }, [])).toBe('')
    expect(teamAgentsContextText({ teams: [], runs: [] }, [])).toBe('')
  })
})

describe('delegation runtime', () => {
  it('operator delegates a DSH member as a fresh continuable spawn teammate with its preset, model pin and brief', async () => {
    // Given a squad member with preset, model and brief, When it is delegated, Then one spawn activation starts with the member pins and the brief opening the prompt.
    const resolvePreset = vi.fn(async (preset: string) => preset)
    const { runtime, subagents } = buildRuntime({ resolvePreset })
    const result = await runtime.delegate({ target: 'Research / Scout', prompt: 'Review the diff' }, { parent, signal, callId: 'call-1' })
    expect(result).toEqual({ name: 'agent-1' })
    expect(resolvePreset).toHaveBeenCalledWith('xundong')
    expect(subagents.calls[0]).toMatchObject({
      provider: 'spawn',
      label: 'Scout',
      agentPreset: 'xundong',
      agentOptions: { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' },
      maxDepth: 1,
      prompt: [{ type: 'text', text: 'Reads the diff\nand names the risky parts\n\nReview the diff' }],
      parent,
      signal,
      delivery: 'parent',
    })
    expect(subagents.calls[0]?.name).toBeUndefined()
  })

  it('operator gets the member brief injected into a Host-delegated teammate and kept for follow-up turns', async () => {
    // Given a bound member session, When its reserved child starts, Then the binding stays available so a later resumed teammate still receives the brief.
    const bindings = new MemberSessionBindings()
    const { runtime, subagents } = buildRuntime({
      bindMemberSession: binding => bindings.bind(binding),
      newSessionId: () => 'child-reserved',
    })
    const result = await runtime.delegate({ target: 'Research / Scout', prompt: 'Implement the sync endpoint' }, { parent, signal })
    expect(result).toEqual({ name: 'agent-1' })
    expect(subagents.calls[0]).toMatchObject({ childId: 'child-reserved', provider: 'spawn' })
    await Promise.resolve()
    const view = () => ({ teams: [teamOf()], runs: [], delegatedSessions: bindings.snapshot() })
    expect(memberBriefFor({ agent: { id: 'child-reserved' } }, view())).toBe('Reads the diff\nand names the risky parts')
    expect(bindings.snapshot()).toEqual([{ sessionId: 'child-reserved', teamId: 'team-1', memberId: 'member-1' }])
  })

  it('operator releases the reserved teammate brief binding when activation fails', async () => {
    // Given a failing spawn activation, When the Host reserves a child id, Then the refusal is named and no stale binding remains.
    const bindings = new MemberSessionBindings()
    const { runtime } = buildRuntime({
      bindMemberSession: binding => bindings.bind(binding),
      newSessionId: () => 'child-failed',
      failStart: true,
    })
    expect(await codeOf(() => runtime.delegate({ target: 'Scout', prompt: 'Go' }, { parent, signal }))).toBe('session-create-failed')
    expect(bindings.snapshot()).toEqual([])
  })

  it('operator passing description and name overrides the label and teammate name', async () => {
    // Given delegation arguments with description and name, When the member starts, Then the activation carries both values.
    const { runtime, subagents } = buildRuntime()
    const result = await runtime.delegate({ target: 'Scout', prompt: 'Go', description: 'Diff reviewer', name: 'reviewer' }, { parent, signal })
    expect(result).toEqual({ name: 'reviewer' })
    expect(subagents.calls[0]).toMatchObject({ label: 'Diff reviewer', name: 'reviewer' })
  })

  it('operator delegates a harness-bound member and a standalone harness profile through the harness starter', async () => {
    // Given a harness member and a standalone profile, When each is delegated, Then the harness starter receives the profile, the member brief where present, and the calling context.
    const starter = fakeStarter()
    const team = teamOf({
      members: [memberOf({ id: 'm2', name: 'Claude helper', harness: 'claude', preset: undefined, permission: undefined, model: undefined, reasoningEffort: undefined, brief: 'Reviews the patch' })],
    })
    const profiles = [fakeProfile({ id: 'claude', name: 'Claude', adapter: 'claude-code' }), fakeProfile({ id: 'codex', name: 'Codex', adapter: 'codex' })]
    const { runtime } = buildRuntime({ teams: [team], profiles, adapters: { 'claude-code': 'Claude Code', codex: 'Codex' }, starter: starter.starter })
    await runtime.delegate({ target: 'Claude helper', prompt: 'Review this patch' }, { parent, signal, callId: 'call-2' })
    expect(starter.calls[0]).toMatchObject({
      profile: { id: 'claude' },
      request: { description: 'Claude helper', prompt: 'Reviews the patch\n\nReview this patch' },
      exec: { parent, signal, callId: 'call-2' },
    })
    await runtime.delegate({ target: 'harness:codex', prompt: 'Write tests' }, { parent, signal })
    expect(starter.calls[1]).toMatchObject({
      profile: { id: 'codex' },
      request: { description: 'Codex', prompt: 'Write tests' },
    })
  })

  it('operator delegating a disabled harness member or missing adapter is refused before any activation', async () => {
    // Given a disabled profile and a missing adapter, When each is delegated, Then each refusal carries its stable code and the harness starter is not called.
    const starter = fakeStarter()
    const team = teamOf({
      members: [memberOf({ id: 'm2', name: 'Claude helper', harness: 'claude', preset: undefined, permission: undefined, model: undefined, reasoningEffort: undefined, brief: 'x' })],
    })
    const disabled = buildRuntime({ teams: [team], profiles: [fakeProfile({ id: 'claude', name: 'Claude', adapter: 'claude-code', enabled: false })], starter: starter.starter })
    expect(await codeOf(() => disabled.runtime.delegate({ target: 'Claude helper', prompt: 'Go' }, { parent, signal }))).toBe('harness-disabled')
    const missing = buildRuntime({ teams: [team], profiles: [fakeProfile({ id: 'claude', name: 'Claude', adapter: 'claude-code' })], adapters: {}, starter: starter.starter })
    expect(await codeOf(() => missing.runtime.delegate({ target: 'Claude helper', prompt: 'Go' }, { parent, signal }))).toBe('harness-adapter-unavailable')
    expect(starter.calls).toEqual([])
  })

  it('operator with an unusable model pin or missing spawn capabilities is refused before starting', async () => {
    // Given a member with an invalid model pin, a missing spawn provider and a provider without agentPreset, When delegated, Then each is refused with a stable code and no activation starts.
    const badPin = teamOf({ members: [memberOf({ model: '/missing-provider' })] })
    expect(await codeOf(() => buildRuntime({ teams: [badPin] }).runtime.delegate({ target: 'Scout', prompt: 'Go' }, { parent, signal }))).toBe('model-pin-invalid')
    const missingProvider = buildRuntime({ provider: undefined })
    expect(await codeOf(() => missingProvider.runtime.delegate({ target: 'Scout', prompt: 'Go' }, { parent, signal }))).toBe('session-create-failed')
    const noPresetCapabilities = { ...SPAWN_CAPABILITIES, agentPreset: false }
    const noPreset = buildRuntime({ provider: spawnProvider({ capabilities: noPresetCapabilities }) })
    expect(await codeOf(() => noPreset.runtime.delegate({ target: 'Scout', prompt: 'Go' }, { parent, signal }))).toBe('session-create-failed')
    expect(noPreset.subagents.calls).toEqual([])
  })

  it('operator with a blank task or an over-cap harness prompt is refused before contacting any backend', async () => {
    // Given a blank task and a harness prompt over the cap, When delegated, Then each is refused as invalid without an activation.
    const starter = fakeStarter()
    const profiles = [fakeProfile({ id: 'claude', name: 'Claude', adapter: 'claude-code' })]
    const built = buildRuntime({ profiles, starter: starter.starter })
    expect(await codeOf(() => built.runtime.delegate({ target: 'Scout', prompt: '   ' }, { parent, signal }))).toBe('invalid-request')
    expect(await codeOf(() => built.runtime.delegate({ target: 'harness:claude', prompt: 'x'.repeat(32_001) }, { parent, signal }))).toBe('invalid-request')
    expect(built.subagents.calls).toEqual([])
    expect(starter.calls).toEqual([])
  })
})
