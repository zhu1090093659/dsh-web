/**
 * Identifies squad Leads and renders their roster as a context
 * because complete presets drop untagged sections.
 */
import type { RunRecord, TeamDefinition } from '../protocol.ts'
import { sortTeams } from '../core/definition.ts'
import { createMemberTargetResolver, harnessTargetHandle } from './team-delegate.ts'

export interface SquadRunView {
  readonly run: RunRecord
  readonly team: TeamDefinition
}

export interface SquadLedgerView {
  readonly teams: readonly TeamDefinition[]
  readonly runs: readonly RunRecord[]
}

export function squadRunFor(sessionId: string | undefined, view: SquadLedgerView): SquadRunView | undefined {
  if (sessionId === undefined) return undefined
  let newest: RunRecord | undefined
  for (const run of view.runs) {
    if (run.kind !== 'squad' || run.sessionId !== sessionId) continue
    if (newest === undefined || run.createdAt > newest.createdAt) newest = run
  }
  if (newest === undefined) return undefined
  const team = view.teams.find(candidate => candidate.id === newest.teamId)
  return team === undefined ? undefined : { run: newest, team }
}

/** Flatten without summarizing; the Lead passes the brief verbatim to its teammate. */
export function briefText(brief: string | undefined): string {
  const single = (brief ?? '').replace(/\s+/gu, ' ').trim()
  return single === '' ? 'none; state the task in the spawn prompt' : single
}

export interface SquadHarnessInfo {
  readonly name: string
  readonly toolName: string
  readonly adapterLabel: string
  readonly enabled: boolean
  /** True only when the profile is enabled and its adapter sub-plugin is installed. */
  readonly callable: boolean
}

export interface TeamHarnessInfo extends SquadHarnessInfo {
  readonly id: string
  readonly description?: string
  readonly transport: 'local' | 'ssh'
}

export const ROSTER_BRIEF_SUMMARY_MAX = 160

export function briefSummary(brief: string | undefined, max = ROSTER_BRIEF_SUMMARY_MAX): string {
  const single = (brief ?? '').replace(/\s+/gu, ' ').trim()
  if (single === '') return 'none'
  return single.length <= max ? single : single.slice(0, Math.max(0, max - 3)) + '...'
}

export function squadContextText(
  sessionId: string | undefined,
  view: SquadLedgerView,
  harnessOf?: (id: string) => SquadHarnessInfo | undefined,
): string {
  const squad = squadRunFor(sessionId, view)
  if (squad === undefined) return ''
  const { run, team } = squad
  const lines = [
    'You lead the agent squad "' + team.name + '".',
    run.goal === undefined
      ? 'Squad goal: not stated yet; ask the user what the squad must achieve before splitting the work.'
      : 'Squad goal: ' + run.goal,
    'This run asks the Host to switch Team mode on for this session. When it did, the shared task board (team_task_create, team_task_list, team_task_get, team_task_update) and the team collaboration policy are available to you and to every teammate you start, and the board is the plan: a step that is not on it does not exist. If this session has no team_task_* tool, the switch did not happen — say so and plan without a board instead of inventing one.',
    '',
    'Members (' + String(team.members.length) + '):',
  ]
  for (const member of team.members) {
    if (member.harness !== undefined) {
      const info = harnessOf?.(member.harness)
      const callable = info === undefined
        ? 'unavailable'
        : info.callable
          ? info.toolName
          : 'unavailable (' + (info.enabled ? 'adapter not installed' : 'disabled') + ')'
      lines.push('- ' + member.name
        + ' | harness ' + (info === undefined ? member.harness + ' (profile unavailable)' : info.name + ' (' + info.adapterLabel + ')' + (info.enabled ? '' : ', disabled'))
        + ' | callable tool ' + callable
        + ' | brief: ' + briefText(member.brief))
      continue
    }
    lines.push('- ' + member.name
      + ' | preset ' + (member.preset ?? 'deployment default')
      + ' | permission ' + (member.permission ?? 'deployment default') + ', inherited from you: a teammate always runs with its parent session permission'
      + ' | model ' + (member.model ?? 'deployment default')
      + ' | brief: ' + briefText(member.brief))
  }
  lines.push(
    '',
    'Start every member with agents_delegate whenever that tool is visible: target is the member handle listed above (or the member name) and prompt is the concrete task. The Host applies the preset or harness, model pin and full brief itself, and registers each DSH teammate session for the member-brief system-prompt section. Do not start a squad member with subagent or a per-harness tool directly while agents_delegate is available: those paths bypass the Host binding and can drop the member rules. A harness member started through agents_delegate stays an external one-shot run.',
    'Only when agents_delegate is not available, start each preset member with the subagent tool:',
    '- description: the member name exactly as listed above; it becomes that teammate label.',
    '- agent_preset: the member preset id. Like the model parameters it appears only when this deployment offers a selectable preset list; when it is missing, say in your reply which pin this deployment cannot honour instead of dropping it silently.',
    '- provider, model and reasoning_effort: the member model pin. A session that offers no subagent model selection does not show these parameters; when one is missing, say in your reply which pin this deployment cannot honour instead of dropping it silently.',
    '- prompt: begin with that member brief verbatim, then the concrete task. A teammate system prompt belongs to its preset, so the brief travels in this first message.',
    'Start each harness member with the callable harness tool the roster names for it: description is that member name exactly, prompt opens with the member brief verbatim then the concrete task. A harness member runs in its own CLI process and accepts no follow-up messages.',
    'Put one task per work item on the board, use blockedBy for dependencies, and let each teammate claim and finish its own task. Steer a running teammate with send_message and collect it with wait_agent.',
  )
  return lines.join('\n')
}

/** Roster of every callable squad member and enabled standalone harness for a Team-enabled root session. */
export function teamAgentsContextText(
  view: SquadLedgerView,
  harnesses: readonly TeamHarnessInfo[] = [],
): string {
  const teams = sortTeams(view.teams).filter(team => team.members.length > 0)
  const bound = new Set<string>()
  for (const team of view.teams) {
    for (const member of team.members) {
      if (member.harness !== undefined) bound.add(member.harness)
    }
  }
  const standalone = harnesses
    .filter(info => info.enabled && !bound.has(info.id))
    .slice()
    .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  if (teams.length === 0 && standalone.length === 0) return ''
  const lines = [
    'Agent Teams is enabled in this session. dsh-agents provides the callable agents and harnesses below.',
    'Call agents_delegate({ target, prompt, name?, description? }) with one exact target string and a concrete task in prompt. The Host applies the member preset, model pin and full brief itself, and registers each DSH teammate session for the member-brief system-prompt section, so do not paste the brief. Do not start a listed target with subagent or a per-harness tool directly.',
    '',
  ]
  if (teams.length > 0) {
    const handleOf = createMemberTargetResolver(view.teams)
    const harnessById = new Map<string, TeamHarnessInfo>()
    for (const info of harnesses) {
      if (!harnessById.has(info.id)) harnessById.set(info.id, info)
    }
    lines.push('Squads (' + String(teams.length) + '):')
    for (const team of teams) {
      lines.push('- ' + team.name + (team.description === undefined ? '' : ' - ' + briefSummary(team.description, 200)))
      for (const member of team.members) {
        const handle = handleOf(team, member)
        if (member.harness !== undefined) {
          const info = harnessById.get(member.harness)
          const runtime = info === undefined
            ? 'harness ' + member.harness + ' (profile unavailable)'
            : 'harness ' + info.name + ' (' + info.adapterLabel + (info.enabled ? '' : ', disabled') + ')'
          lines.push('  - target "' + handle + '" | ' + runtime + ' | brief: ' + briefSummary(member.brief))
          continue
        }
        lines.push('  - target "' + handle + '" | DSH | preset ' + (member.preset ?? 'deployment default')
          + ' | model ' + (member.model ?? 'deployment default')
          + ' | permission ' + (member.permission ?? 'deployment default') + ' (inherited from you)'
          + ' | brief: ' + briefSummary(member.brief))
      }
    }
    lines.push('')
  }
  if (standalone.length > 0) {
    lines.push('Harnesses (enabled profiles with no bound squad member):')
    for (const info of standalone) {
      lines.push('- target "' + harnessTargetHandle(info) + '" | ' + info.name + ' (' + info.adapterLabel + ', ' + info.transport + ')'
        + (info.callable ? '' : ' | unavailable (adapter not installed)')
        + (info.description === undefined ? '' : ' | ' + briefSummary(info.description, 200)))
    }
    lines.push('')
  }
  lines.push(
    'DSH targets become continuable Team teammates: the returned name addresses send_message and team task ownership, and list_agents shows them. Harness targets are external one-shot CLI runs: they return a final result but do not appear in list_agents, accept no send_message and cannot own a team task; keep their work item on the lead.',
    'For multi-step work, create one shared task per work item with team_task_create when those tools are available, start the matching target for each task, and collect results with wait_agent. Only the root can assign tasks; every DSH teammate claims its own.',
  )
  return lines.join('\n')
}

/** The harness Lead runs outside DSH, so the roster travels in its prompt rather than a system context. */
export function harnessLeadPrompt(
  team: TeamDefinition,
  goal: string | undefined,
  harnessOf?: (id: string) => SquadHarnessInfo | undefined,
): string {
  const lines = [
    'You lead the agent squad "' + team.name + '".',
    goal === undefined
      ? 'Squad goal: not stated yet; ask the user what the squad must achieve before starting work.'
      : 'Squad goal: ' + goal,
    'You are running as the Lead on an external CLI harness. This runtime exposes no DSH subagent or team task-board tools, so plan and complete the goal directly with your own tools; the roster below is context, not a set of callable teammates.',
    '',
    'Members (' + String(team.members.length) + '):',
  ]
  for (const member of team.members) {
    if (member.harness !== undefined) {
      const info = harnessOf?.(member.harness)
      lines.push('- ' + member.name
        + ' | harness ' + (info === undefined ? member.harness + ' (profile unavailable)' : info.name + ' (' + info.adapterLabel + ')' + (info.enabled ? '' : ', disabled'))
        + ' | brief: ' + briefText(member.brief))
      continue
    }
    lines.push('- ' + member.name
      + ' | preset ' + (member.preset ?? 'deployment default')
      + ' | permission ' + (member.permission ?? 'deployment default')
      + ' | model ' + (member.model ?? 'deployment default')
      + ' | brief: ' + briefText(member.brief))
  }
  return lines.join('\n')
}
