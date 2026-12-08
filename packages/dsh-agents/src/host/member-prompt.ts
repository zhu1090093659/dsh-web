import type { RunRecord, TeamDefinition } from '../protocol.ts'

export const MEMBER_PROMPT_SECTION_NAME = 'dsh-agents:member-brief'

const DEFAULT_MEMBER_PROMPT_ORDER = 1

export interface AssembleIdentity {
  sessionId?: string
}

export interface MemberPromptView {
  teams: readonly TeamDefinition[]
  runs: readonly RunRecord[]
}

/** Read both supported agent identity fields; never guess when neither is a string. */
export function assembleIdentity(context: unknown): AssembleIdentity {
  if (typeof context !== 'object' || context === null) return {}
  const agent = (context as { agent?: unknown }).agent
  if (typeof agent !== 'object' || agent === null) return {}
  const fields = agent as { id?: unknown; sessionId?: unknown }
  const sessionId = typeof fields.id === 'string' && fields.id !== ''
    ? fields.id
    : typeof fields.sessionId === 'string' && fields.sessionId !== ''
      ? fields.sessionId
      : undefined
  return sessionId === undefined ? {} : { sessionId }
}

function latestRunFor(runs: readonly RunRecord[], sessionId: string): RunRecord | undefined {
  let newest: RunRecord | undefined
  for (const run of runs) {
    if (run.sessionId !== sessionId) continue
    if (newest === undefined || run.createdAt > newest.createdAt) newest = run
  }
  return newest
}

/** Inject only for a current member run; every other assembly contributes nothing. */
export function memberBriefFor(context: unknown, view: MemberPromptView): string {
  const identity = assembleIdentity(context)
  if (identity.sessionId === undefined) return ''
  const run = latestRunFor(view.runs, identity.sessionId)
  if (run === undefined) return ''
  const team = view.teams.find(candidate => candidate.id === run.teamId)
  if (team === undefined) return ''
  const member = team.members.find(candidate => candidate.id === run.memberId)
  if (member === undefined) return ''
  return member.brief?.trim() ?? ''
}

export interface MemberPromptRegistry {
  section(section: {
    name: string
    order: number
    text: (context: never) => string
  }): () => void
  getSectionOrder?(name: 'DEPLOYMENT_PERSONA_PREFIX'): number
}

/** Place the brief after the persona and read the ledger at assemble time. */
export function registerMemberPromptSeam(registry: MemberPromptRegistry, readView: () => MemberPromptView): () => void {
  const personaOrder = typeof registry.getSectionOrder === 'function'
    ? registry.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX')
    : 0
  return registry.section({
    name: MEMBER_PROMPT_SECTION_NAME,
    order: (Number.isFinite(personaOrder) ? personaOrder : 0) + DEFAULT_MEMBER_PROMPT_ORDER,
    text: (context: never) => memberBriefFor(context, readView()),
  })
}
