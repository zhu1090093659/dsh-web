/**
 * Read dsh-agents' ledger directly and fail closed: invalid data yields no bindings, so this Host claims no work.
 * Bindings select member ids; execution settings always come from the ledger, never the browser.
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const AGENTS_HOME_DIRECTORY = 'dsh-agents'

export const AGENTS_LEDGER_FILE = 'ledger.json'

export interface AgentsMemberDefinition {
  id: string
  teamId: string
  name: string
  preset?: string
  permission?: 'read-only' | 'workspace-write' | 'danger-full-access'
  model?: string
  reasoningEffort?: string
  brief?: string
}

export interface AgentsTeamDefinition {
  id: string
  name: string
  workspaceId?: string
  members: AgentsMemberDefinition[]
}

export interface AgentsLedgerView {
  teams: AgentsTeamDefinition[]
  problem?: string
}

export interface BoundAgent {
  memberId: string
  teamId: string
  teamName: string
  name: string
  preset?: string
  model?: string
  reasoningEffort?: string
  workspaceId?: string
}

export interface TeamAgentBinding {
  memberId: string
  name?: string
}

export function resolveDshHome(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const raw = env.DSH_HOME
  if (raw !== undefined && raw.trim() !== '') {
    const value = raw.trim()
    if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(1))
    return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) ? value : join(process.cwd(), value)
  }
  return join(home, '.dsh')
}

export function agentsLedgerPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return join(resolveDshHome(env, home), AGENTS_HOME_DIRECTORY, AGENTS_LEDGER_FILE)
}

/** Invalid or missing ledgers yield no teams plus a reason instead of throwing. */
export async function readAgentsLedger(
  file: string,
  read: (path: string) => Promise<string> = async path => await readFile(path, 'utf8'),
): Promise<AgentsLedgerView> {
  let raw: string
  try {
    raw = await read(file)
  } catch {
    return { teams: [], problem: 'the dsh-agents ledger is not readable at ' + file }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { teams: [], problem: 'the dsh-agents ledger at ' + file + ' is not valid JSON' }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { teams: [], problem: 'the dsh-agents ledger at ' + file + ' has an unknown shape' }
  }
  const rawTeams = (parsed as { teams?: unknown }).teams
  if (!Array.isArray(rawTeams)) return { teams: [], problem: 'the dsh-agents ledger at ' + file + ' lists no teams' }
  const teams: AgentsTeamDefinition[] = []
  for (const entry of rawTeams) {
    if (typeof entry !== 'object' || entry === null) continue
    const team = entry as Record<string, unknown>
    if (typeof team.id !== 'string' || typeof team.name !== 'string') continue
    const members: AgentsMemberDefinition[] = []
    for (const rawMember of Array.isArray(team.members) ? team.members : []) {
      if (typeof rawMember !== 'object' || rawMember === null) continue
      const member = rawMember as Record<string, unknown>
      if (typeof member.id !== 'string' || typeof member.name !== 'string') continue
      members.push({
        id: member.id,
        teamId: team.id,
        name: member.name,
        ...(typeof member.preset === 'string' && member.preset !== '' ? { preset: member.preset } : {}),
        ...(typeof member.brief === 'string' && member.brief !== '' ? { brief: member.brief } : {}),
        ...(typeof member.model === 'string' && member.model !== '' ? { model: member.model } : {}),
        ...(typeof member.reasoningEffort === 'string' && member.reasoningEffort !== '' ? { reasoningEffort: member.reasoningEffort } : {}),
      })
    }
    teams.push({
      id: team.id,
      name: team.name,
      ...(typeof team.workspaceId === 'string' && team.workspaceId !== '' ? { workspaceId: team.workspaceId } : {}),
      members,
    })
  }
  return teams.length === 0
    ? { teams, problem: 'the dsh-agents ledger at ' + file + ' defines no team' }
    : { teams }
}

/** Skip bindings whose member disappeared; the hub keeps its existing agent record. */
export function resolveBindings(
  bindings: readonly TeamAgentBinding[],
  view: AgentsLedgerView,
): { agents: BoundAgent[]; problems: string[] } {
  const agents: BoundAgent[] = []
  const problems: string[] = []
  const seen = new Set<string>()
  for (const binding of bindings) {
    const memberId = binding.memberId.trim()
    if (memberId === '' || seen.has(memberId)) continue
    seen.add(memberId)
    const team = view.teams.find(candidate => candidate.members.some(member => member.id === memberId))
    const member = team?.members.find(candidate => candidate.id === memberId)
    if (team === undefined || member === undefined) {
      problems.push('the bound member ' + memberId + ' is not defined in the dsh-agents ledger')
      continue
    }
    const name = binding.name !== undefined && binding.name.trim() !== '' ? binding.name.trim() : member.name
    agents.push({
      memberId,
      teamId: team.id,
      teamName: team.name,
      name,
      ...(member.preset === undefined ? {} : { preset: member.preset }),
      ...(member.model === undefined ? {} : { model: member.model }),
      ...(member.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort }),
      ...(team.workspaceId === undefined ? {} : { workspaceId: team.workspaceId }),
    })
  }
  return { agents, problems }
}