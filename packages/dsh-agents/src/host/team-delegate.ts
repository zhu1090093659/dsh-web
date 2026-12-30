import { AgentsError } from '../core/errors.ts'
import { sortTeams } from '../core/definition.ts'
import type { HarnessProfile, MemberDefinition, TeamDefinition } from '../protocol.ts'

/** The ledger and harness snapshot target resolution reads. */
export interface DelegateTargetView {
  readonly teams: readonly TeamDefinition[]
  readonly harnesses: readonly HarnessProfile[]
}

export type DelegateTarget =
  | { readonly kind: 'member'; readonly team: TeamDefinition; readonly member: MemberDefinition }
  | { readonly kind: 'harness'; readonly profile: HarnessProfile; readonly member?: MemberDefinition; readonly team?: TeamDefinition }

export interface DelegateRequest {
  readonly target: string
  readonly prompt: string
  readonly description?: string
  readonly name?: string
  readonly executionMode?: 'session' | 'one-shot'
}

export interface DelegateStartResult {
  readonly name: string
}

function matchesIdOrName(id: string, name: string, value: string): boolean {
  return value === id || value === name
}

function ambiguous(raw: string, candidates: readonly string[]): AgentsError {
  const shown = candidates.slice(0, 3).join(', ')
  const more = candidates.length > 3 ? ', ...' : ''
  return new AgentsError('invalid-request', 'target "' + raw + '" is ambiguous (' + String(candidates.length) + ' matches: ' + shown + more + '); use one of those exact targets')
}

/** A roster-stable target string that stays unique even when two squads share names. */
export function memberTargetHandle(team: TeamDefinition, member: MemberDefinition, view: Pick<DelegateTargetView, 'teams'>): string {
  const base = team.name + ' / ' + member.name
  let collisions = 0
  for (const candidate of view.teams) {
    for (const entry of candidate.members) {
      if (candidate.name + ' / ' + entry.name === base) collisions += 1
    }
  }
  return collisions > 1 ? team.id + ' / ' + member.id : base
}

export function createMemberTargetResolver(teams: readonly TeamDefinition[]): (team: TeamDefinition, member: MemberDefinition) => string {
  const collisions = new Map<string, number>()
  for (const team of teams) {
    for (const member of team.members) {
      const base = team.name + ' / ' + member.name
      collisions.set(base, (collisions.get(base) ?? 0) + 1)
    }
  }
  return (team: TeamDefinition, member: MemberDefinition): string => {
    const base = team.name + ' / ' + member.name
    return (collisions.get(base) ?? 0) > 1 ? team.id + ' / ' + member.id : base
  }
}

export function harnessTargetHandle(profile: { readonly id: string }): string {
  return 'harness:' + profile.id
}

function harnessByIdOrName(raw: string, harnesses: readonly HarnessProfile[]): HarnessProfile | undefined {
  const byId = harnesses.find(profile => profile.id === raw)
  if (byId !== undefined) return byId
  const byName = harnesses.filter(profile => profile.name === raw)
  if (byName.length > 1) throw ambiguous(raw, byName.map(harnessTargetHandle))
  return byName[0]
}

function memberFromQualified(raw: string, value: string, view: DelegateTargetView): DelegateTarget | undefined {
  const parts = raw.split('/').map(part => part.trim())
  if (parts.length < 2) return undefined
  const matches: Array<{ team: TeamDefinition; member: MemberDefinition }> = []
  for (let index = 1; index < parts.length; index += 1) {
    const teamPart = parts.slice(0, index).join('/').trim()
    const memberPart = parts.slice(index).join('/').trim()
    if (teamPart === '' || memberPart === '') continue
    for (const team of view.teams) {
      if (!matchesIdOrName(team.id, team.name, teamPart)) continue
      for (const member of team.members) {
        if (matchesIdOrName(member.id, member.name, memberPart)) matches.push({ team, member })
      }
    }
  }
  if (matches.length === 0) return undefined
  if (matches.length > 1) throw ambiguous(value, matches.map(entry => memberTargetHandle(entry.team, entry.member, view)))
  const only = matches[0] as { team: TeamDefinition; member: MemberDefinition }
  return { kind: 'member', team: only.team, member: only.member }
}

/**
 * Resolve a model-supplied target against the squad ledger and enabled harness profiles.
 * Explicit `harness:` and member ids win; qualified `squad / member` names resolve duplicate names.
 */
export function resolveDelegateTarget(rawTarget: string, view: DelegateTargetView): DelegateTarget {
  const raw = rawTarget.trim()
  if (raw === '') throw new AgentsError('invalid-request', 'a delegation target must not be blank')
  const teams = sortTeams(view.teams)
  const sorted = { teams, harnesses: view.harnesses }
  if (raw.startsWith('harness:')) {
    const name = raw.slice('harness:'.length).trim()
    if (name === '') throw new AgentsError('invalid-request', 'a harness target needs a profile id or name after harness:')
    const profile = harnessByIdOrName(name, view.harnesses)
    if (profile === undefined) throw new AgentsError('harness-not-found', 'no harness profile matches "' + name + '"')
    return { kind: 'harness', profile }
  }
  const byId = teams.flatMap(team => team.members
    .filter(member => member.id === raw)
    .map(member => ({ team, member })))
  if (byId.length === 1) return { kind: 'member', ...byId[0] as { team: TeamDefinition; member: MemberDefinition } }
  if (byId.length > 1) throw ambiguous(raw, byId.map(entry => memberTargetHandle(entry.team, entry.member, sorted)))
  const byName = teams.flatMap(team => team.members
    .filter(member => member.name === raw)
    .map(member => ({ team, member })))
  if (byName.length === 1) return { kind: 'member', ...byName[0] as { team: TeamDefinition; member: MemberDefinition } }
  if (byName.length > 1) throw ambiguous(raw, byName.map(entry => memberTargetHandle(entry.team, entry.member, sorted)))
  const qualified = memberFromQualified(raw, raw, sorted)
  if (qualified !== undefined) return qualified
  const profile = harnessByIdOrName(raw, view.harnesses)
  if (profile !== undefined) return { kind: 'harness', profile }
  throw new AgentsError('invalid-request', 'no squad member or harness profile matches target "' + raw + '"; use a target from the team roster')
}

/** The member brief opens the prompt verbatim; the concrete task follows it. */
export function delegatePromptText(brief: string | undefined, task: string): string {
  const briefText = (brief ?? '').trim()
  const taskText = task.trim()
  return briefText === '' ? taskText : briefText + '\n\n' + taskText
}
