import type { HarnessProfile, MemberDefinition, MemberDraft, TeamDefinition, TeamDraft } from '../protocol.ts'

export function createTeam(draft: TeamDraft, now: number, id: string): TeamDefinition {
  return {
    id,
    name: draft.name,
    ...(draft.description === undefined ? {} : { description: draft.description }),
    ...(draft.workspaceId === undefined ? {} : { workspaceId: draft.workspaceId }),
    ...(draft.leadPreset === undefined ? {} : { leadPreset: draft.leadPreset }),
    ...(draft.leadHarness === undefined ? {} : { leadHarness: draft.leadHarness }),
    ...(draft.leadPetId === undefined ? {} : { leadPetId: draft.leadPetId }),
    ...(draft.order === undefined ? {} : { order: draft.order }),
    createdAt: now,
    updatedAt: now,
    members: [],
  }
}

/** Replace all editable fields; omitted fields are cleared while ledger-owned identity survives. */
export function applyTeamDraft(team: TeamDefinition, draft: TeamDraft, now: number): TeamDefinition {
  return {
    id: team.id,
    name: draft.name,
    ...(draft.description === undefined ? {} : { description: draft.description }),
    ...(draft.workspaceId === undefined ? {} : { workspaceId: draft.workspaceId }),
    ...(draft.leadPreset === undefined ? {} : { leadPreset: draft.leadPreset }),
    ...(draft.leadHarness === undefined ? {} : { leadHarness: draft.leadHarness }),
    ...(draft.leadPetId === undefined ? {} : { leadPetId: draft.leadPetId }),
    ...(draft.order === undefined ? {} : { order: draft.order }),
    createdAt: team.createdAt,
    updatedAt: now,
    members: team.members,
  }
}

export function createMember(draft: MemberDraft, teamId: string, now: number, id: string): MemberDefinition {
  return {
    id,
    teamId,
    name: draft.name,
    ...(draft.preset === undefined ? {} : { preset: draft.preset }),
    ...(draft.harness === undefined ? {} : { harness: draft.harness }),
    ...(draft.permission === undefined ? {} : { permission: draft.permission }),
    ...(draft.model === undefined ? {} : { model: draft.model }),
    ...(draft.reasoningEffort === undefined ? {} : { reasoningEffort: draft.reasoningEffort }),
    ...(draft.brief === undefined ? {} : { brief: draft.brief }),
    ...(draft.petId === undefined ? {} : { petId: draft.petId }),
    createdAt: now,
    updatedAt: now,
  }
}

/** Keep id, teamId and createdAt; an edit cannot move a member between teams. */
export function applyMemberDraft(member: MemberDefinition, draft: MemberDraft, now: number): MemberDefinition {
  return {
    ...createMember(draft, member.teamId, member.createdAt, member.id),
    createdAt: member.createdAt,
    updatedAt: now,
  }
}

export function touchTeam(team: TeamDefinition, now: number): TeamDefinition {
  return { ...team, updatedAt: now }
}

export function sortTeams(teams: readonly TeamDefinition[]): TeamDefinition[] {
  return [...teams].sort((left, right) => {
    const leftOrder = left.order ?? Number.POSITIVE_INFINITY
    const rightOrder = right.order ?? Number.POSITIVE_INFINITY
    if (leftOrder !== rightOrder) return leftOrder < rightOrder ? -1 : 1
    if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })
}

export function findTeam(teams: readonly TeamDefinition[], teamId: string): TeamDefinition | undefined {
  return teams.find(team => team.id === teamId)
}

export function findMember(team: TeamDefinition, memberId: string): MemberDefinition | undefined {
  return team.members.find(member => member.id === memberId)
}

/** Apply CLI-level member overrides over a harness profile without mutating the saved ledger row. */
export function withHarnessOverrides(profile: HarnessProfile, overrides?: { model?: string; reasoningEffort?: string }): HarnessProfile {
  if (overrides === undefined) return profile
  const model = overrides.model?.trim()
  const reasoningEffort = overrides.reasoningEffort?.trim()
  return {
    ...profile,
    ...(model === undefined || model === '' ? {} : { model }),
    ...(reasoningEffort === undefined || reasoningEffort === '' ? {} : { reasoningEffort }),
  }
}
