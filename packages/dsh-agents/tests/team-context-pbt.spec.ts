import { describe, expect, it } from 'vitest'
import { arb, forAll, type Arbitrary } from '../../../shared/testing/pbt.ts'
import { teamAgentsContextText, type SquadLedgerView, type TeamHarnessInfo } from '../src/host/squad.ts'
import { createMemberTargetResolver, memberTargetHandle } from '../src/host/team-delegate.ts'
import type { MemberDefinition, TeamDefinition } from '../src/protocol.ts'

const HANDLE_SEED = 0x5eeda11
const ROSTER_SEED = 0x5eedb22
const PBT_RUNS = 300

function memberOf(overrides: Partial<MemberDefinition> = {}): MemberDefinition {
  return {
    id: 'm1',
    teamId: 't1',
    name: 'member',
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

function teamOf(overrides: Partial<TeamDefinition> = {}): TeamDefinition {
  return {
    id: 't1',
    name: 'Squad',
    createdAt: 100,
    updatedAt: 100,
    members: [],
    ...overrides,
  }
}

function harnessOf(overrides: Partial<TeamHarnessInfo> = {}): TeamHarnessInfo {
  return {
    id: 'h0',
    name: 'Harness 0',
    toolName: 'subagent_harness_h0',
    adapterLabel: 'ACP',
    enabled: true,
    callable: true,
    transport: 'local',
    ...overrides,
  }
}

function optionalOf<T>(item: Arbitrary<T>, presentProbability: number): Arbitrary<T | undefined> {
  return {
    generate(rng, size) {
      return rng.bool(presentProbability) ? item.generate(rng, size) : undefined
    },
    *shrink(value) {
      if (value !== undefined) yield undefined
    },
  }
}

const NAME_POOL = ['Dup', 'Squad A', 'a/b', 'a / b', 'Shared', '', '\u4e2d\u6587', 'Team / Slash', 'b / c'] as const

const nameArb: Arbitrary<string> = arb.oneOf(
  arb.constantFrom(...NAME_POOL),
  arb.map(arb.array(arb.constantFrom('a', 'b', '/', ' / ', 'Dup'), 1, 3), parts => parts.join('')),
)

const memberArb: Arbitrary<MemberDefinition> = arb.map(
  arb.record({
    id: arb.constantFrom('m1', 'm2', 'm3', 'shared-id', 'id/slash'),
    name: nameArb,
    harness: optionalOf(arb.constantFrom('h0', 'h1', 'h-dup', '', 'h-missing', '__proto__'), 0.45),
    preset: optionalOf(arb.constantFrom('standard', '', 'preset/x'), 0.6),
    permission: optionalOf(arb.constantFrom<NonNullable<MemberDefinition['permission']>>('read-only', 'workspace-write', 'danger-full-access'), 0.6),
    model: optionalOf(arb.constantFrom('provider/model', ''), 0.5),
    brief: optionalOf(arb.constantFrom(
      '',
      '   ',
      'plain brief',
      'line1\n  line2\tend',
      'a'.repeat(160),
      'a'.repeat(161),
      'brief '.repeat(40),
      '  padded  text  ',
    ), 0.85),
    createdAt: arb.integer(100, 300),
  }),
  draft => ({ ...draft, teamId: 'draft-team', updatedAt: draft.createdAt + 1_000 }),
)

const teamArb: Arbitrary<TeamDefinition> = arb.map(
  arb.record({
    id: arb.constantFrom('t1', 't2', 't3', 't/slash'),
    name: nameArb,
    description: optionalOf(arb.constantFrom('', 'Squad desc', '  multi\n line  ', 'd'.repeat(200), 'd'.repeat(201)), 0.7),
    order: optionalOf(arb.constantFrom(-1, 0, 1, 2), 0.5),
    createdAt: arb.constantFrom(100, 200, 200, 300),
    members: arb.array(memberArb, 0, 7),
  }),
  draft => ({
    ...draft,
    updatedAt: draft.createdAt + 1_000,
    members: draft.members.map(member => ({ ...member, teamId: draft.id })),
  }),
)

const harnessArb: Arbitrary<TeamHarnessInfo> = arb.map(
  arb.record({
    id: arb.constantFrom('h0', 'h1', 'h2', 'h-dup', '', '__proto__'),
    name: arb.constantFrom('H0', 'H1', 'DupH', 'Harness / X'),
    adapterLabel: arb.constantFrom('ACP', 'CLI', 'Codex'),
    enabled: arb.boolean(),
    callable: arb.boolean(),
    description: optionalOf(arb.constantFrom('', 'desc', 'd'.repeat(205)), 0.6),
    transport: arb.constantFrom<'local' | 'ssh'>('local', 'ssh'),
  }),
  draft => ({ ...draft, toolName: 'subagent_' + draft.id.replaceAll('/', '_') }),
)

interface ContextCase {
  readonly view: SquadLedgerView
  readonly harnesses: TeamHarnessInfo[]
  readonly probes: Array<{ readonly team: TeamDefinition; readonly member: MemberDefinition }>
}

const contextArb: Arbitrary<ContextCase> = arb.map(
  arb.record({
    teams: arb.array(teamArb, 0, 7),
    harnesses: arb.array(harnessArb, 0, 10),
    probe: arb.record({
      teamId: arb.constantFrom('t1', 'probe-team', 't/slash'),
      teamName: nameArb,
      memberId: arb.constantFrom('m1', 'probe-member', 'id/slash'),
      memberName: nameArb,
    }),
  }),
  ({ teams, harnesses, probe }) => {
    const freshTeam = teamOf({ id: probe.teamId, name: probe.teamName })
    const probes: Array<{ readonly team: TeamDefinition; readonly member: MemberDefinition }> = [
      {
        team: freshTeam,
        member: memberOf({ id: probe.memberId, teamId: freshTeam.id, name: probe.memberName }),
      },
    ]
    const firstTeam = teams[0]
    if (firstTeam !== undefined) {
      probes.push({
        team: { ...firstTeam, id: 'external-' + probe.teamId },
        member: firstTeam.members[0] ?? memberOf({ id: probe.memberId, teamId: firstTeam.id, name: probe.memberName }),
      })
    }
    return { view: { teams, runs: [] }, harnesses, probes }
  },
)

function refBriefSummary(brief: string | undefined, max = 160): string {
  const collapsed = (brief ?? '').replace(/\s+/gu, ' ').trim()
  if (collapsed.length === 0) return 'none'
  if (collapsed.length <= max) return collapsed
  return collapsed.slice(0, Math.max(0, max - 3)) + '...'
}

function refHandle(teams: readonly TeamDefinition[], team: TeamDefinition, member: MemberDefinition): string {
  const base = team.name + ' / ' + member.name
  let count = 0
  for (const candidate of teams) {
    for (const entry of candidate.members) {
      if (candidate.name + ' / ' + entry.name === base) count += 1
    }
  }
  return count > 1 ? team.id + ' / ' + member.id : base
}

function refHarnessFirst(harnesses: readonly TeamHarnessInfo[], id: string): TeamHarnessInfo | undefined {
  for (const info of harnesses) {
    if (info.id === id) return info
  }
  return undefined
}

function refHarnessLast(harnesses: readonly TeamHarnessInfo[], id: string): TeamHarnessInfo | undefined {
  let found: TeamHarnessInfo | undefined
  for (const info of harnesses) {
    if (info.id === id) found = info
  }
  return found
}

interface ReferenceRenderPolicy {
  readonly handle: (teams: readonly TeamDefinition[], team: TeamDefinition, member: MemberDefinition) => string
  readonly harnessById: (harnesses: readonly TeamHarnessInfo[], id: string) => TeamHarnessInfo | undefined
}

const REFERENCE_POLICY: ReferenceRenderPolicy = { handle: refHandle, harnessById: refHarnessFirst }

function renderRosterReference(view: SquadLedgerView, harnesses: readonly TeamHarnessInfo[], policy: ReferenceRenderPolicy = REFERENCE_POLICY): string {
  const sortedTeams = [...view.teams].sort((left, right) => {
    const leftOrder = left.order === undefined ? Number.POSITIVE_INFINITY : left.order
    const rightOrder = right.order === undefined ? Number.POSITIVE_INFINITY : right.order
    if (leftOrder !== rightOrder) return leftOrder < rightOrder ? -1 : 1
    if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  }).filter(team => team.members.length > 0)
  const bound = new Set<string>()
  for (const team of view.teams) {
    for (const member of team.members) {
      if (member.harness !== undefined) bound.add(member.harness)
    }
  }
  const standalone: TeamHarnessInfo[] = []
  for (const info of harnesses) {
    if (info.enabled && !bound.has(info.id)) standalone.push(info)
  }
  standalone.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  if (sortedTeams.length === 0 && standalone.length === 0) return ''
  const lines: string[] = [
    'Agent Teams is enabled in this session. dsh-agents provides the callable agents and harnesses below.',
    'Call agents_delegate({ target, prompt, name?, description? }) with one exact target string and a concrete task in prompt. The Host applies the member preset, model pin and full brief itself, and registers each DSH teammate session for the member-brief system-prompt section, so do not paste the brief. Do not start a listed target with subagent or a per-harness tool directly.',
    '',
  ]
  if (sortedTeams.length > 0) {
    lines.push('Squads (' + String(sortedTeams.length) + '):')
    for (const team of sortedTeams) {
      lines.push('- ' + team.name + (team.description === undefined ? '' : ' - ' + refBriefSummary(team.description, 200)))
      for (const member of team.members) {
        const handle = policy.handle(view.teams, team, member)
        if (member.harness !== undefined) {
          const info = policy.harnessById(harnesses, member.harness)
          const runtime = info === undefined
            ? 'harness ' + member.harness + ' (profile unavailable)'
            : 'harness ' + info.name + ' (' + info.adapterLabel + (info.enabled ? '' : ', disabled') + ')'
          lines.push('  - target "' + handle + '" | ' + runtime + ' | brief: ' + refBriefSummary(member.brief))
        } else {
          lines.push('  - target "' + handle + '" | DSH | preset ' + (member.preset ?? 'deployment default')
            + ' | model ' + (member.model ?? 'deployment default')
            + ' | permission ' + (member.permission ?? 'deployment default') + ' (inherited from you)'
            + ' | brief: ' + refBriefSummary(member.brief))
        }
      }
    }
    lines.push('')
  }
  if (standalone.length > 0) {
    lines.push('Harnesses (enabled profiles with no bound squad member):')
    for (const info of standalone) {
      lines.push('- target "harness:' + info.id + '" | ' + info.name + ' (' + info.adapterLabel + ', ' + info.transport + ')'
        + (info.callable ? '' : ' | unavailable (adapter not installed)')
        + (info.description === undefined ? '' : ' | ' + refBriefSummary(info.description, 200)))
    }
    lines.push('')
  }
  lines.push(
    'DSH targets become continuable Team teammates: the returned name addresses send_message and team task ownership, and list_agents shows them. Harness targets are external one-shot CLI runs: they return a final result but do not appear in list_agents, accept no send_message and cannot own a team task; keep their work item on the lead.',
    'For multi-step work, create one shared task per work item with team_task_create when those tools are available, start the matching target for each task, and collect results with wait_agent. Only the root can assign tasks; every DSH teammate claims its own.',
  )
  return lines.join('\n')
}

function oracleMatches(got: string, expected: string): boolean {
  return got === expected
}

const WITNESS_TEAMS: TeamDefinition[] = [
  teamOf({
    id: 'tb',
    name: 'Dup Squad',
    createdAt: 50,
    description: 'x'.repeat(230),
    members: [
      memberOf({ id: 'mb1', teamId: 'tb', name: 'helper', harness: 'h-dup', brief: 'b'.repeat(170) }),
      memberOf({ id: 'mb2', teamId: 'tb', name: 'solo', brief: undefined }),
    ],
  }),
  teamOf({
    id: 'ta',
    name: 'Dup Squad',
    order: 1,
    createdAt: 100,
    description: 'Alpha brief\n line',
    members: [
      memberOf({ id: 'ma1', teamId: 'ta', name: 'helper', preset: 'standard', permission: 'read-only', model: undefined, brief: '  reads\n code  ' }),
    ],
  }),
  teamOf({ id: 't-empty', name: 'Empty', members: [] }),
]

const WITNESS_HARNESSES: TeamHarnessInfo[] = [
  harnessOf({ id: 'h-dup', name: 'First Dup Harness', adapterLabel: 'ACP', enabled: true, callable: true }),
  harnessOf({ id: 'h-dup', name: 'Second Dup Harness', adapterLabel: 'CLI', enabled: false, callable: false, transport: 'ssh' }),
  harnessOf({ id: 'h-stand', name: 'Standalone SSH', adapterLabel: 'SSH', enabled: true, callable: false, transport: 'ssh', description: 'standalone desc' }),
  harnessOf({ id: 'h-off', name: 'Disabled Standalone', enabled: false, callable: true }),
]

describe('team context precomputed target handles and roster rendering', () => {
  it('operator precomputed member target resolver matches memberTargetHandle across squads collisions and slash names', () => {
    // Given arbitrary squads with duplicate names, slash-bearing names, and probe members outside the ledger
    const report = forAll(contextArb, ({ view, probes }) => {
      const resolve = createMemberTargetResolver(view.teams)
      for (const team of view.teams) {
        for (const member of team.members) {
          expect(oracleMatches(resolve(team, member), memberTargetHandle(team, member, view))).toBe(true)
        }
      }
      for (const probe of probes) {
        expect(oracleMatches(resolve(probe.team, probe.member), memberTargetHandle(probe.team, probe.member, view))).toBe(true)
      }
      return true
    }, { seed: HANDLE_SEED, runs: PBT_RUNS })

    // When faulty handle rules run on collision and unique-name witnesses
    const wView = { teams: WITNESS_TEAMS }
    const resolveWitness = createMemberTargetResolver(wView.teams)
    const collidingTeam = WITNESS_TEAMS[1]!
    const collidingMember = collidingTeam.members[0]!
    const uniqueMember = WITNESS_TEAMS[0]!.members[1]!
    const expectedColliding = memberTargetHandle(collidingTeam, collidingMember, wView)
    const expectedUnique = memberTargetHandle(collidingTeam, uniqueMember, wView)
    const mutantNoFallback = (team: TeamDefinition, member: MemberDefinition): string => team.name + ' / ' + member.name
    const mutantOffByOne = (team: TeamDefinition, member: MemberDefinition): string => {
      const base = team.name + ' / ' + member.name
      let count = 0
      for (const candidate of wView.teams) {
        for (const entry of candidate.members) {
          if (candidate.name + ' / ' + entry.name === base) count += 1
        }
      }
      return count >= 1 ? team.id + ' / ' + member.id : base
    }

    // Then the fixed-seed property passes and both wrong mutations are rejected by the oracle
    expect(report.passed).toBe(PBT_RUNS)
    expect(report.seed).toBe(HANDLE_SEED)
    expect(expectedColliding).toBe('ta / ma1')
    expect(expectedUnique).toBe('Dup Squad / solo')
    expect(oracleMatches(resolveWitness(collidingTeam, collidingMember), expectedColliding)).toBe(true)
    expect(oracleMatches(mutantNoFallback(collidingTeam, collidingMember), expectedColliding)).toBe(false)
    expect(oracleMatches(mutantOffByOne(collidingTeam, uniqueMember), expectedUnique)).toBe(false)
  })

  it('operator Team agents context matches independent roster oracle byte for byte', () => {
    // Given arbitrary squads with empty teams, duplicate and slash names, harness bindings, and duplicate harness ids
    const report = forAll(contextArb, ({ view, harnesses }) => {
      const expected = renderRosterReference(view, harnesses)
      expect(oracleMatches(teamAgentsContextText(view, harnesses), expected)).toBe(true)
      if (harnesses.length === 0) expect(oracleMatches(teamAgentsContextText(view), expected)).toBe(true)
      return true
    }, { seed: ROSTER_SEED, runs: PBT_RUNS })

    // When faulty collision, id-fallback, and harness first-match policies render a witness roster
    const wView: SquadLedgerView = { teams: WITNESS_TEAMS, runs: [] }
    const expected = renderRosterReference(wView, WITNESS_HARNESSES)
    const realText = teamAgentsContextText(wView, WITNESS_HARNESSES)
    const noFallbackPolicy: ReferenceRenderPolicy = {
      handle: (_teams, team, member) => team.name + ' / ' + member.name,
      harnessById: refHarnessFirst,
    }
    const alwaysIdPolicy: ReferenceRenderPolicy = {
      handle: (_teams, team, member) => team.id + ' / ' + member.id,
      harnessById: refHarnessFirst,
    }
    const lastHarnessPolicy: ReferenceRenderPolicy = { handle: refHandle, harnessById: refHarnessLast }
    const noFallbackText = renderRosterReference(wView, WITNESS_HARNESSES, noFallbackPolicy)
    const alwaysIdText = renderRosterReference(wView, WITNESS_HARNESSES, alwaysIdPolicy)
    const lastHarnessText = renderRosterReference(wView, WITNESS_HARNESSES, lastHarnessPolicy)
    const standaloneOnlyView: SquadLedgerView = { teams: [], runs: [] }
    const emptyTeamView: SquadLedgerView = { teams: [teamOf({ members: [] })], runs: [] }

    // Then real rendering matches the oracle and all three wrong-mutation renderings fail it
    expect(report.passed).toBe(PBT_RUNS)
    expect(report.seed).toBe(ROSTER_SEED)
    expect(oracleMatches(realText, expected)).toBe(true)
    expect(realText).toContain('target "ta / ma1"')
    expect(realText).toContain('target "tb / mb1" | harness First Dup Harness (ACP)')
    expect(realText).toContain('target "Dup Squad / solo"')
    expect(realText).toContain('target "harness:h-stand" | Standalone SSH (SSH, ssh) | unavailable (adapter not installed)')
    expect(realText.includes('harness:h-off')).toBe(false)
    expect(oracleMatches(noFallbackText, expected)).toBe(false)
    expect(oracleMatches(alwaysIdText, expected)).toBe(false)
    expect(oracleMatches(lastHarnessText, expected)).toBe(false)
    expect(oracleMatches(teamAgentsContextText({ teams: [], runs: [] }, []), '')).toBe(true)
    expect(oracleMatches(teamAgentsContextText(standaloneOnlyView, WITNESS_HARNESSES), renderRosterReference(standaloneOnlyView, WITNESS_HARNESSES))).toBe(true)
    expect(oracleMatches(teamAgentsContextText(emptyTeamView, []), '')).toBe(true)
  })
})
