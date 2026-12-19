// Map the plugin's rows without repairing unreadable values; a repaired squad is one the user never wrote.

import {
  CODE_SQUADS_UNAVAILABLE,
  METHOD_SQUADS_LIST,
  METHOD_SQUADS_RUN_MEMBER,
  METHOD_SQUADS_RUNS,
  METHOD_SQUADS_RUN_SQUAD,
  METHOD_SQUADS_STATE,
} from './protocol.ts'

export const SQUAD_METHODS: ReadonlySet<string> = new Set([
  METHOD_SQUADS_STATE,
  METHOD_SQUADS_LIST,
  METHOD_SQUADS_RUNS,
  METHOD_SQUADS_RUN_MEMBER,
  METHOD_SQUADS_RUN_SQUAD,
])

export type SquadMemberPermission = 'read-only' | 'workspace-write' | 'danger-full-access'

const PERMISSIONS: ReadonlySet<string> = new Set<SquadMemberPermission>(['read-only', 'workspace-write', 'danger-full-access'])

export interface SquadMember {
  id: string
  name: string
  preset?: string
  harness?: string
  permission?: SquadMemberPermission
  model?: string
  reasoningEffort?: string
  brief?: string
}

export interface Squad {
  id: string
  name: string
  description?: string
  workspaceId?: string
  leadPreset?: string
  leadHarness?: string
  order?: number
  members: SquadMember[]
}

export interface SquadRun {
  id: string
  squadId: string
  kind: 'squad' | 'member'
  memberId?: string
  sessionId?: string
  harness?: string
  createdAt: number
  status: 'running' | 'settled' | 'failed'
  failure?: string
}

export interface SquadsState {
  squads: Squad[]
  runs: SquadRun[]
  presets?: string[]
  host: { ownerPid?: number }
}

export interface SquadMemberRunRequest {
  squadId: string
  memberId: string
  firstMessage?: string
}

export interface SquadRunRequest {
  squadId: string
  goal?: string
}

export class SquadRefusal extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'SquadRefusal'
    this.code = code
  }
}

export function isSquadRefusal(value: unknown): value is SquadRefusal {
  return value instanceof SquadRefusal
}

export interface SquadTransport {
  state(): Promise<unknown>
  runMember(request: SquadMemberRunRequest): Promise<unknown>
  runSquad(request: SquadRunRequest): Promise<unknown>
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function optionalText(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  return typeof value === 'string' && value !== '' ? value : null
}

function unusable(what: string): SquadRefusal {
  return new SquadRefusal(CODE_SQUADS_UNAVAILABLE, `the dsh-agents answer carries ${what} this bridge cannot read`)
}







function memberOf(value: unknown, squadId?: string): SquadMember {
  const row = record(value)
  if (row === undefined) throw unusable('a member row that is not an object')
  if (typeof row.id !== 'string' || row.id === '' || typeof row.name !== 'string' || row.name === '') {
    throw unusable('a member row without an id and a name')
  }
  if (squadId !== undefined && row.teamId !== undefined && row.teamId !== squadId) {
    throw unusable('a member row of another squad')
  }
  const preset = optionalText(row.preset)
  const harness = optionalText(row.harness)
  const model = optionalText(row.model)
  const reasoningEffort = optionalText(row.reasoningEffort)
  const brief = optionalText(row.brief)
  if (preset === null || harness === null || model === null || reasoningEffort === null || brief === null) throw unusable('a member pin that is not text')
  if (row.permission !== undefined && !PERMISSIONS.has(String(row.permission))) throw unusable('a member permission outside the DSH presets')
  return {
    id: row.id,
    name: row.name,
    ...(preset === undefined ? {} : { preset }),
    ...(harness === undefined ? {} : { harness }),
    ...(row.permission === undefined ? {} : { permission: row.permission as SquadMemberPermission }),
    ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(brief === undefined ? {} : { brief }),
  }
}






function squadOf(value: unknown): Squad {
  const row = record(value)
  if (row === undefined) throw unusable('a squad row that is not an object')
  if (typeof row.id !== 'string' || row.id === '' || typeof row.name !== 'string' || row.name === '') {
    throw unusable('a squad row without an id and a name')
  }
  const description = optionalText(row.description)
  const workspaceId = optionalText(row.workspaceId)
  const leadPreset = optionalText(row.leadPreset)
  const leadHarness = optionalText(row.leadHarness)
  if (description === null || workspaceId === null || leadPreset === null || leadHarness === null) throw unusable('a squad pin that is not text')
  if (leadPreset !== undefined && leadHarness !== undefined) throw unusable('a squad row carrying both a lead preset and a lead harness')
  if (row.order !== undefined && (typeof row.order !== 'number' || !Number.isInteger(row.order))) throw unusable('a squad order that is not a whole number')
  if (!Array.isArray(row.members)) throw unusable('a squad row with no member list')
  return {
    id: row.id,
    name: row.name,
    ...(description === undefined ? {} : { description }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(leadPreset === undefined ? {} : { leadPreset }),
    ...(leadHarness === undefined ? {} : { leadHarness }),
    ...(row.order === undefined ? {} : { order: row.order }),
    members: row.members.map(member => memberOf(member, row.id as string)),
  }
}








function runOf(value: unknown): SquadRun {
  const row = record(value)
  if (row === undefined) throw unusable('a run row that is not an object')
  if (typeof row.id !== 'string' || row.id === '' || typeof row.teamId !== 'string' || row.teamId === '') {
    throw unusable('a run row without an id and a squad id')
  }
  const sessionId = optionalText(row.sessionId)
  const harness = optionalText(row.harness)
  if (sessionId === null || harness === null) throw unusable('a run pin that is not text')
  if (sessionId === undefined && harness === undefined) throw unusable('a run row without a session id or a harness id')
  if (sessionId !== undefined && harness !== undefined) throw unusable('a run row carrying both a session id and a harness id')
  if (typeof row.createdAt !== 'number' || !Number.isFinite(row.createdAt)) throw unusable('a run row without a creation time')
  if (row.status !== 'running' && row.status !== 'settled' && row.status !== 'failed') throw unusable('a run row outside the three statuses')
  if (row.kind !== undefined && row.kind !== 'member' && row.kind !== 'squad') throw unusable('a run of an unknown kind')
  if (row.failure !== undefined && typeof row.failure !== 'string') throw unusable('a run failure that is not text')
  const kind = row.kind === 'squad' ? 'squad' : 'member'
  if (kind === 'member' && (typeof row.memberId !== 'string' || row.memberId === '')) throw unusable('a member run without a member id')
  if (kind === 'squad' && row.memberId !== undefined) throw unusable('a squad run that names a member')
  return {
    id: row.id,
    squadId: row.teamId,
    kind,
    ...(kind === 'squad' ? {} : { memberId: row.memberId as string }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(harness === undefined ? {} : { harness }),
    createdAt: row.createdAt,
    status: row.status,
    ...(row.failure === undefined ? {} : { failure: row.failure }),
  }
}







function presetsOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  return value.every(entry => typeof entry === 'string' && entry !== '') ? [...value] as string[] : undefined
}






function hostOf(value: unknown): SquadsState['host'] {
  const pid = record(value)?.ownerPid
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? { ownerPid: pid } : {}
}







export function squadsStateOf(source: unknown): SquadsState {
  const body = record(source)
  if (body === undefined || !Array.isArray(body.teams) || !Array.isArray(body.runs)) {
    throw new SquadRefusal(CODE_SQUADS_UNAVAILABLE, 'the dsh-agents state answer is not a squad domain this bridge can read')
  }
  const presets = presetsOf(body.presets)
  return {
    squads: body.teams.map(squadOf),
    runs: body.runs.map(runOf),
    ...(presets === undefined ? {} : { presets }),
    host: hostOf(body.host),
  }
}






export function squadRunOf(source: unknown): SquadRun {
  const run = record(record(source)?.run)
  if (run === undefined) throw new SquadRefusal(CODE_SQUADS_UNAVAILABLE, 'the dsh-agents run answer carries no run this bridge can read')
  return runOf(run)
}


function textArg(payload: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = payload[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}






function messageArg(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'string') return null
  return value.trim() === '' ? undefined : value
}








export function parseSquadMemberRun(payload: Readonly<Record<string, unknown>>): SquadMemberRunRequest | undefined {
  const squadId = textArg(payload, 'squadId')
  const memberId = textArg(payload, 'memberId')
  if (squadId === undefined || memberId === undefined) return undefined
  const firstMessage = messageArg(payload.firstMessage)
  if (firstMessage === null) return undefined
  return { squadId, memberId, ...(firstMessage === undefined ? {} : { firstMessage }) }
}






export function parseSquadRun(payload: Readonly<Record<string, unknown>>): SquadRunRequest | undefined {
  const squadId = textArg(payload, 'squadId')
  if (squadId === undefined) return undefined
  const goal = messageArg(payload.goal)
  if (goal === null) return undefined
  return { squadId, ...(goal === undefined ? {} : { goal }) }
}
