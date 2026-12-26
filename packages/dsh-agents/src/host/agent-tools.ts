import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolContextUnavailableError, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { isAgentsError } from '../core/errors.ts'
import {
  AGENTS_PERMISSIONS,
  ID_MAX_LENGTH,
  parseMemberDeleteRequestBody,
  parseMemberDraft,
  parseMemberRequestBody,
  parseRunRequestBody,
  parseSquadRunRequestBody,
  parseTeamDeleteRequestBody,
  parseTeamRequestBody,
  type AgentsErrorCode,
  type AgentsStateView,
  type MemberDefinition,
  type MemberDraft,
  type RunRecord,
  type RunRequestBody,
  type SquadRunRequestBody,
  type TeamDefinition,
  type TeamDraft,
} from '../protocol.ts'
import type { DelegateRequest, DelegateStartResult } from './team-delegate.ts'
import { listFormationPresets } from '../core/formation.ts'
import { buildFormationTools, type FormationToolHost } from './formation-tools.ts'

export const AGENTS_TOOL_NAMES = [
  'squads_catalog',
  'squads_list',
  'squads_read',
  'squads_create',
  'squads_update',
  'squads_delete',
  'squad_member_add',
  'squad_member_update',
  'squad_member_remove',
  'squads_run_member',
  'squads_run_squad',
  'agents_delegate',
  'squad_formation_plan',
  'squad_formation_status',
  'squad_formation_step',
  'squad_formation_debrief',
] as const

export const AGENTS_TOOL_GUIDANCE = 'dsh-agents owns this Host\'s agent-squad definitions, and the Web GUI squad panel edits the same ledger. Call squads_catalog before proposing any configuration so every preset, model, workspace and enabled harness id comes from the Host rather than memory; never invent ids. squads_list and squads_read inspect definitions; squads_create, squads_update, squads_delete, squad_member_add, squad_member_update and squad_member_remove edit them; squads_run_member and squads_run_squad launch standalone runs; agents_delegate starts a squad member or harness profile as a teammate of the calling session, applying the member preset, model pin and brief itself. A squad is a named set of member definitions sharing one workspace; a member either pins an agent preset, a permission preset, a model route with a reasoning effort, and a brief that becomes that member session system prompt, or binds a harness profile id (mutually exclusive with DSH preset and permission pins; model and reasoningEffort may override the harness defaults), in which case its brief opens the task text handed to the external CLI harness. A squad Lead likewise binds either leadPreset (a DSH session with the native team task board) or leadHarness (an external CLI harness given the roster and goal in its prompt, with no DSH session or task board). An update is a partial merge: an omitted field keeps its current value and an empty string clears it, and a name must not be blank. squads_delete and squad_member_remove require confirm: true and answer with the deleted name. A run may cost API quota: squads_run_member opens one real DSH session for a DSH member or starts the bound CLI harness directly for a harness member, squads_run_squad opens the Lead session of the whole squad with the goal carried by the squad context or the harness prompt, never by a first message, and agents_delegate starts a teammate in the calling session. A squad that pins no workspace is runnable: its session is composed in the Host default session directory. A run is refused before any session exists when a pinned workspace cannot be resolved on this Host, when the pinned agent preset is unknown, when a harness profile is missing or disabled, or when the ledger is unreadable; refusals arrive as ok:false with a stable code. Formation presets relay, pincer, race and cover run through squad_formation_plan (opens a Unified Ask for human briefing confirmation by default and picks a different agent for reviewer than the first engineer), squad_formation_status, squad_formation_step (gate-claimed starts and reports) and squad_formation_debrief (runs real test objectives in the workspace; all-green passes or reviewer signoff only when no objectives exist, failures record lessons). Budget caps read dsh-usage spend and pause plus ask the user over budget; private formation skills live in a private directory scoped only to the Lead agent, never into shared skill directories. Chinese triggers: 小队 / 小队定义 / 智能体小队 / 阵型 / 接力 / 分区并行 / 竞速 / 逐步审查 / 测试目标验收.'

export interface AgentsToolHost {
  stateView(): Promise<AgentsStateView>
  saveTeam(draft: TeamDraft): TeamDefinition
  deleteTeam(teamId: string): void
  saveMember(teamId: string, draft: MemberDraft): TeamDefinition
  deleteMember(teamId: string, memberId: string): TeamDefinition
  run(request: RunRequestBody, origin?: { parentSessionId?: string; callId?: string }): Promise<RunRecord>
  runSquad(request: SquadRunRequestBody): Promise<RunRecord>
}

export interface AgentsDelegateContext {
  readonly parent: Agent
  readonly signal: AbortSignal
  readonly callId?: string
}

export interface AgentsDelegateFace {
  delegate(request: DelegateRequest, context: AgentsDelegateContext): Promise<DelegateStartResult>
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

function renderJson(_args: unknown, value: unknown): [{ type: 'text'; text: string }] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

function json(value: unknown): Json {
  return value as Json
}

function refused(code: AgentsErrorCode, message: string): Json {
  return json({ ok: false, code, message })
}

function refusalOf(error: unknown): Json {
  if (isAgentsError(error)) return refused(error.code, error.message)
  throw error
}

function invalidId(message: string): Json {
  return refused('invalid-request', message + ': every id must be a non-blank string of at most ' + ID_MAX_LENGTH + ' characters')
}

function squadIdOf(value: unknown): string | undefined {
  return parseTeamDeleteRequestBody({ teamId: value })?.teamId
}

function memberSummary(member: MemberDefinition): Record<string, unknown> {
  return {
    id: member.id,
    name: member.name,
    ...(member.preset === undefined ? {} : { preset: member.preset }),
    ...(member.harness === undefined ? {} : { harness: member.harness }),
    ...(member.permission === undefined ? {} : { permission: member.permission }),
    ...(member.model === undefined ? {} : { model: member.model }),
    ...(member.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort }),
    ...(member.petId === undefined ? {} : { petId: member.petId }),
  }
}

function teamSummary(team: TeamDefinition): Record<string, unknown> {
  return {
    id: team.id,
    name: team.name,
    ...(team.description === undefined ? {} : { description: team.description }),
    ...(team.workspaceId === undefined ? {} : { workspaceId: team.workspaceId }),
    ...(team.leadPreset === undefined ? {} : { leadPreset: team.leadPreset }),
    ...(team.leadHarness === undefined ? {} : { leadHarness: team.leadHarness }),
    ...(team.leadPetId === undefined ? {} : { leadPetId: team.leadPetId }),
    memberCount: team.members.length,
    members: team.members.map(memberSummary),
  }
}

async function currentTeam(host: AgentsToolHost, squadId: string): Promise<TeamDefinition | undefined> {
  return (await host.stateView()).teams.find(team => team.id === squadId)
}

function merged(next: string | undefined, current: string | undefined): string | undefined {
  return next === '' ? undefined : next === undefined ? current : next
}

export function buildAgentsTools(host: AgentsToolHost, delegate?: AgentsDelegateFace, formations?: FormationToolHost): ToolDefinition[] {
  return [
    buildCatalogTool(host),
    buildListTool(host),
    buildReadTool(host),
    buildCreateTool(host),
    buildUpdateTool(host),
    buildDeleteTool(host),
    buildMemberAddTool(host),
    buildMemberUpdateTool(host),
    buildMemberRemoveTool(host),
    buildRunMemberTool(host),
    buildRunSquadTool(host),
    buildDelegateTool(delegate),
    ...buildFormationTools(formations),
  ]
}

function buildDelegateTool(delegate: AgentsDelegateFace | undefined): ToolDefinition {
  return defineTool({
    name: 'agents_delegate',
    host: 'independent',
    description: 'Start one dsh-agents squad member or external CLI harness from the team roster. A DSH member starts as a fresh continuable subagent, which is a Team teammate when Agent Teams is enabled: it appears in list_agents, accepts send_message, and can own team tasks. A harness target starts its CLI as an external one-shot run: it delivers a final result, appears in no list_agents, accepts no send_message and cannot own a team task. The Host applies the member preset, model pin and full brief itself, so put only the concrete task in prompt. Returns the activation name immediately; completion arrives as a subagent notice.',
    parameters: {
      target: { type: 'string', required: true, description: 'Target from the team roster: a squad member handle ("<squad> / <member>"), a unique member name or id, "harness:<id>" or a unique harness profile name.' },
      prompt: { type: 'string', required: true, description: 'The complete concrete task for the agent. The Host prepends the member brief verbatim; do not repeat the brief.' },
      description: { type: 'string', description: 'Optional short display label for the teammate; defaults to the target member or harness name.' },
      name: { type: 'string', description: 'Optional lowercase agent name used by list_agents, send_message and team task ownership; omitted names default to agent-N.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, const: 'activation' },
          name: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: 'started subagent ' + value.name }],
      presentationMeta: (_args, value) => ({ kind: value.kind, name: value.name }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new ToolContextUnavailableError('agents_delegate requires a calling agent (exec.agent was undefined)')
      if (delegate === undefined) throw new ToolContextUnavailableError('agents_delegate requires the Host subagent runtime')
      const callId = typeof exec.callId === 'string' && exec.callId !== '' ? exec.callId : undefined
      const started = await delegate.delegate({
        target: args.target,
        prompt: args.prompt,
        ...(args.description === undefined ? {} : { description: args.description }),
        ...(args.name === undefined ? {} : { name: args.name }),
      }, {
        parent,
        signal: exec.signal,
        ...(callId === undefined ? {} : { callId }),
      })
      return { kind: 'activation' as const, name: started.name }
    },
  })
}

function buildCatalogTool(host: AgentsToolHost): ToolDefinition {
  return defineTool({
    name: 'squads_catalog',
    host: 'independent',
    description: 'Read the configuration choices this Host can actually honor before proposing or saving a squad. Read-only and free. Returns offered agent presets, selectable model routes with supported reasoning efforts, workspaces with ids and titles, enabled Harness profiles that can back an external member, and the three member permission modes. Do not invent ids that are absent from this reply.',
    parameters: {},
    output: { schema: { type: 'json' }, render: renderJson },
    async execute() {
      try {
        const state = await host.stateView()
        return json({
          ok: true,
          presets: state.presets ?? [],
          models: (state.models ?? []).map(model => ({ provider: model.provider, model: model.model, ...(model.label === undefined ? {} : { label: model.label }), ...(model.efforts === undefined ? {} : { efforts: model.efforts }) })),
          workspaces: state.workspaces ?? [],
          harnesses: (state.harnesses ?? []).filter(profile => profile.enabled).map(profile => ({ id: profile.id, name: profile.name, adapter: profile.adapter, ...(profile.description === undefined ? {} : { description: profile.description }) })),
          permissions: AGENTS_PERMISSIONS,
          formations: listFormationPresets(),
        })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}

function buildListTool(host: AgentsToolHost): ToolDefinition {
  return defineTool({
    name: 'squads_list',
    host: 'independent',
    description: 'List every squad definition this Host holds, with its roster and the pins each member carries. Read-only and free. Use squads_read for one squad\'s full definition, including the member briefs it does not repeat here.',
    parameters: {},
    output: { schema: { type: 'json' }, render: renderJson },
    async execute() {
      try {
        const state = await host.stateView()
        return json({ ok: true, squads: state.teams.map(teamSummary) })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}

function buildReadTool(host: AgentsToolHost): ToolDefinition {
  return defineTool({
    name: 'squads_read',
    host: 'independent',
    description: 'Read one squad definition in full: identity, workspace and lead preset, timestamps, and every member with its brief. Read-only and free. Call it before a partial update, so the fields the update omits are known rather than assumed.',
    parameters: {
      squadId: { type: 'string', description: 'Squad id, as squads_list reports it. Required.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args) {
      const squadId = squadIdOf(args.squadId)
      if (squadId === undefined) return invalidId('squads_read names one squad')
      try {
        const team = await currentTeam(host, squadId)
        if (team === undefined) return refused('team-not-found', 'no squad has the id "' + squadId + '"')
        return json({ ok: true, squad: team })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}

function buildCreateTool(host: AgentsToolHost): ToolDefinition {
  return defineTool({
    name: 'squads_create',
    host: 'independent',
    description: 'Create one squad definition, optionally with its members in the same call. A squad is a reusable roster, not a running team: nothing executes until squads_run_member or squads_run_squad is called. The whole request is validated before the ledger is written, so a rejected member never leaves a half-built squad behind.',
    parameters: {
      name: { type: 'string', required: true, description: 'Squad name; it must not be blank and prefixes the title of every session the squad launches.' },
      description: { type: 'string', description: 'What the squad is for, shown in the panel.' },
      workspaceId: { type: 'string', description: 'Host workspace id every run of this squad lands in. Optional: a squad that pins none runs in the Host default session directory.' },
      leadPreset: { type: 'string', description: 'Agent preset id the whole-squad run composes its Lead session from.' },
      leadHarness: { type: 'string', description: 'Harness profile id that runs the whole-squad Lead as an external CLI agent instead of a DSH session; mutually exclusive with leadPreset.' },
      leadPetId: { type: 'string', description: 'Optional Pet plugin catalog id used as the Lead portrait; omitted is automatic.' },
      members: {
        type: 'array',
        description: 'Member definitions to add in the same call, in roster order.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true, description: 'Member display name; it must not be blank.' },
            harness: { type: 'string', description: 'External harness profile id this member runs through. Mutually exclusive with DSH preset and permission (model and reasoningEffort override the harness defaults); when set, the member run starts that CLI harness instead of a DSH session.' },
            preset: { type: 'string', description: 'Agent preset id this member session composes from.' },
            permission: { type: 'string', description: 'Permission preset applied to the member session before its first step: one of read-only, workspace-write or danger-full-access.' },
            model: { type: 'string', description: 'Model route as provider/model, or a bare model id.' },
            reasoningEffort: { type: 'string', description: 'Reasoning effort id for the pinned model; it travels only with a model pin.' },
            brief: { type: 'string', description: 'Member-level brief that becomes this member session system prompt.' },
            petId: { type: 'string', description: 'Optional Pet plugin catalog id used as this member portrait; omitted is automatic.' },
          },
        },
      },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args) {
      const body = parseTeamRequestBody({
        team: {
          name: args.name,
          ...(args.description === undefined ? {} : { description: args.description }),
          ...(args.workspaceId === undefined ? {} : { workspaceId: args.workspaceId }),
          ...(args.leadPreset === undefined ? {} : { leadPreset: args.leadPreset }),
          ...(args.leadHarness === undefined ? {} : { leadHarness: args.leadHarness }),
          ...(args.leadPetId === undefined ? {} : { leadPetId: args.leadPetId }),
        },
      })
      if (body === undefined) return refused('invalid-request', 'the squad draft is not a usable definition: the name must not be blank and every text field stays within its cap')
      const members: MemberDraft[] = []
      for (const candidate of args.members ?? []) {
        const member = parseMemberDraft(candidate)
        if (member === undefined) {
          return refused('invalid-request', 'member "' + candidate.name + '" is not a usable definition: the name must not be blank, a permission must be one of the three sandbox modes, and every text field stays within its cap')
        }
        members.push(member)
      }
      try {
        let team = host.saveTeam(body.team)
        for (const member of members) team = host.saveMember(team.id, member)
        return json({ ok: true, squad: team })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}

function buildUpdateTool(host: AgentsToolHost): ToolDefinition {
  return defineTool({
    name: 'squads_update',
    host: 'independent',
    description: 'Change one squad definition. A partial merge: a field this call omits keeps the value the squad already has, and an empty string clears an optional one. The name cannot be blank. Members are edited through squad_member_add, squad_member_update and squad_member_remove, never here.',
    parameters: {
      squadId: { type: 'string', description: 'Squad id to change. Required.' },
      name: { type: 'string', description: 'Replacement name; it must not be blank.' },
      description: { type: 'string', description: 'Replacement description; an empty string clears it.' },
      workspaceId: { type: 'string', description: 'Replacement workspace id; an empty string clears it, and a squad that pins none runs in the Host default session directory.' },
      leadPreset: { type: 'string', description: 'Replacement Lead agent preset id; an empty string clears it.' },
      leadHarness: { type: 'string', description: 'Replacement Lead harness profile id; an empty string clears it. Setting one side clears the other unless both are passed together (which is refused).' },
      leadPetId: { type: 'string', description: 'Replacement Lead portrait catalog id; an empty string returns to automatic assignment.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args) {
      const squadId = squadIdOf(args.squadId)
      if (squadId === undefined) return invalidId('squads_update names one squad')
      try {
        const current = await currentTeam(host, squadId)
        if (current === undefined) return refused('team-not-found', 'no squad has the id "' + squadId + '"')
        let leadPreset = merged(args.leadPreset, current.leadPreset)
        let leadHarness = merged(args.leadHarness, current.leadHarness)
        if (args.leadHarness !== undefined && args.leadHarness.trim() !== '' && args.leadPreset === undefined) leadPreset = undefined
        if (args.leadPreset !== undefined && args.leadPreset.trim() !== '' && args.leadHarness === undefined) leadHarness = undefined
        const body = parseTeamRequestBody({
          team: {
            id: current.id,
            name: args.name === undefined ? current.name : args.name,
            description: merged(args.description, current.description),
            workspaceId: merged(args.workspaceId, current.workspaceId),
            leadPreset,
            leadHarness,
            leadPetId: merged(args.leadPetId, current.leadPetId),
            ...(current.order === undefined ? {} : { order: current.order }),
          },
        })
        if (body === undefined) return refused('invalid-request', 'the squad update is not a usable definition: the name must not be blank and every text field stays within its cap')
        return json({ ok: true, squad: host.saveTeam(body.team) })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}

function buildDeleteTool(host: AgentsToolHost): ToolDefinition {
  return defineTool({
    name: 'squads_delete',
    host: 'independent',
    description: 'Delete one squad definition with every member it holds. Destructive and irreversible: pass confirm: true only after the user confirmed it. Run history stays, because it records sessions this Host opened rather than part of the definition. The reply names what was deleted.',
    parameters: {
      squadId: { type: 'string', description: 'Squad id to delete. Required.' },
      confirm: { type: 'boolean', description: 'Must be exactly true; anything else is refused before the ledger is touched.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args) {
      if (args.confirm !== true) return refused('invalid-request', 'squads_delete removes a squad definition; pass confirm: true once the user has confirmed the deletion')
      const squadId = squadIdOf(args.squadId)
      if (squadId === undefined) return invalidId('squads_delete names one squad')
      try {
        const current = await currentTeam(host, squadId)
        if (current === undefined) return refused('team-not-found', 'no squad has the id "' + squadId + '"')
        host.deleteTeam(squadId)
        return json({ ok: true, deleted: { id: current.id, name: current.name } })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}

function buildMemberAddTool(host: AgentsToolHost): ToolDefinition {
  return defineTool({
    name: 'squad_member_add',
    host: 'independent',
    description: 'Add one member definition to a squad. Nothing executes here: the member becomes reachable through squads_run_member, and a whole-squad run composes the Lead from the squad Lead preset, not from this member. The reply carries the saved squad and the new member with the id the Host minted.',
    parameters: {
      squadId: { type: 'string', description: 'Squad to add the member to. Required.' },
      name: { type: 'string', required: true, description: 'Member display name; it must not be blank.' },
      harness: { type: 'string', description: 'External harness profile id this member runs through; mutually exclusive with DSH preset and permission (model and reasoningEffort override the harness defaults).' },
      preset: { type: 'string', description: 'Agent preset id this member session composes from.' },
      permission: { type: 'string', description: 'Permission preset applied to the member session before its first step: one of read-only, workspace-write or danger-full-access.' },
      model: { type: 'string', description: 'Model route as provider/model, or a bare model id.' },
      reasoningEffort: { type: 'string', description: 'Reasoning effort id for the pinned model; it travels only with a model pin.' },
      brief: { type: 'string', description: 'Member-level brief that becomes this member session system prompt; for a harness member it opens the CLI task text.' },
      petId: { type: 'string', description: 'Optional Pet plugin catalog id used as this member portrait; omitted is automatic.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args) {
      const squadId = squadIdOf(args.squadId)
      if (squadId === undefined) return invalidId('squad_member_add names one squad')
      const body = parseMemberRequestBody({
        teamId: squadId,
        member: {
          name: args.name,
          ...(args.harness === undefined ? {} : { harness: args.harness }),
          ...(args.preset === undefined ? {} : { preset: args.preset }),
          ...(args.permission === undefined ? {} : { permission: args.permission }),
          ...(args.model === undefined ? {} : { model: args.model }),
          ...(args.reasoningEffort === undefined ? {} : { reasoningEffort: args.reasoningEffort }),
          ...(args.brief === undefined ? {} : { brief: args.brief }),
          ...(args.petId === undefined ? {} : { petId: args.petId }),
        },
      })
      if (body === undefined) return refused('invalid-request', 'the member draft is not a usable definition: the name must not be blank, a permission must be one of the three sandbox modes, and every text field stays within its cap')
      try {
        const current = await currentTeam(host, body.teamId)
        if (current === undefined) return refused('team-not-found', 'no squad has the id "' + body.teamId + '"')
        const known = new Set(current.members.map(member => member.id))
        const saved = host.saveMember(body.teamId, body.member)
        const added = saved.members.find(member => !known.has(member.id))
        if (added === undefined) throw new Error('the host saved no member row for squad_member_add')
        return json({ ok: true, squad: saved, member: memberSummary(added) })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}

function buildMemberUpdateTool(host: AgentsToolHost): ToolDefinition {
  return defineTool({
    name: 'squad_member_update',
    host: 'independent',
    description: 'Change one member definition of one squad. A partial merge: a field this call omits keeps the value the member already has, and an empty string clears an optional one (including the permission pin). The name cannot be blank. A harness member is exclusive with DSH preset and permission only: clear preset and permission with empty strings before binding a harness, or clear harness with an empty string before pinning them; model and reasoningEffort may stay as harness overrides. A member cannot be moved to another squad; delete it and add it there instead.',
    parameters: {
      squadId: { type: 'string', description: 'Squad the member belongs to. Required.' },
      memberId: { type: 'string', description: 'Member id, as squads_read reports it. Required.' },
      name: { type: 'string', description: 'Replacement display name; it must not be blank.' },
      harness: { type: 'string', description: 'Replacement external harness profile id; an empty string clears it. Mutually exclusive with DSH preset and permission (model and reasoningEffort override the harness defaults).' },
      preset: { type: 'string', description: 'Replacement agent preset id; an empty string clears it.' },
      permission: { type: 'string', description: 'Replacement permission preset, one of read-only, workspace-write or danger-full-access; an empty string clears the pin.' },
      model: { type: 'string', description: 'Replacement model route; an empty string clears it.' },
      reasoningEffort: { type: 'string', description: 'Replacement reasoning effort id; an empty string clears it.' },
      brief: { type: 'string', description: 'Replacement member brief; an empty string clears it.' },
      petId: { type: 'string', description: 'Replacement portrait catalog id; an empty string returns to automatic assignment.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args) {
      const target = parseMemberDeleteRequestBody({ teamId: args.squadId, memberId: args.memberId })
      if (target === undefined) return invalidId('squad_member_update names one member of one squad')
      try {
        const current = await currentTeam(host, target.teamId)
        if (current === undefined) return refused('team-not-found', 'no squad has the id "' + target.teamId + '"')
        const member = current.members.find(candidate => candidate.id === target.memberId)
        if (member === undefined) return refused('member-not-found', 'no member has the id "' + target.memberId + '" in squad "' + current.name + '"')
        const body = parseMemberRequestBody({
          teamId: current.id,
          member: {
            id: member.id,
            name: args.name === undefined ? member.name : args.name,
            harness: merged(args.harness, member.harness),
            preset: merged(args.preset, member.preset),
            permission: merged(args.permission, member.permission),
            model: merged(args.model, member.model),
            reasoningEffort: merged(args.reasoningEffort, member.reasoningEffort),
            brief: merged(args.brief, member.brief),
            petId: merged(args.petId, member.petId),
          },
        })
        if (body === undefined) return refused('invalid-request', 'the member update is not a usable definition: the name must not be blank, a permission must be one of the three sandbox modes, and every text field stays within its cap')
        const saved = host.saveMember(body.teamId, body.member)
        const updated = saved.members.find(candidate => candidate.id === member.id)
        if (updated === undefined) throw new Error('the host returned no row for the member it just updated')
        return json({ ok: true, squad: saved, member: memberSummary(updated) })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}

function buildMemberRemoveTool(host: AgentsToolHost): ToolDefinition {
  return defineTool({
    name: 'squad_member_remove',
    host: 'independent',
    description: 'Delete one member definition from one squad. Destructive and irreversible: pass confirm: true only after the user confirmed it. The squad itself stays, and so does its run history. The reply names the deleted member.',
    parameters: {
      squadId: { type: 'string', description: 'Squad the member belongs to. Required.' },
      memberId: { type: 'string', description: 'Member id to delete. Required.' },
      confirm: { type: 'boolean', description: 'Must be exactly true; anything else is refused before the ledger is touched.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args) {
      if (args.confirm !== true) return refused('invalid-request', 'squad_member_remove deletes a member definition; pass confirm: true once the user has confirmed the deletion')
      const target = parseMemberDeleteRequestBody({ teamId: args.squadId, memberId: args.memberId })
      if (target === undefined) return invalidId('squad_member_remove names one member of one squad')
      try {
        const current = await currentTeam(host, target.teamId)
        if (current === undefined) return refused('team-not-found', 'no squad has the id "' + target.teamId + '"')
        const member = current.members.find(candidate => candidate.id === target.memberId)
        if (member === undefined) return refused('member-not-found', 'no member has the id "' + target.memberId + '" in squad "' + current.name + '"')
        host.deleteMember(target.teamId, target.memberId)
        return json({ ok: true, deleted: { id: member.id, name: member.name, squadId: target.teamId } })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}

function buildRunMemberTool(host: AgentsToolHost): ToolDefinition {
  return defineTool({
    name: 'squads_run_member',
    host: 'independent',
    description: 'Launch one member of one squad and record the run. A DSH-preset member opens one real DSH session and spends API quota; it fails closed before any session exists when the pinned workspace or agent preset cannot be resolved on this Host, or when the member pins an unusable model route, and a squad that pins no workspace runs in the Host default session directory. The member brief reaches that session through its system prompt, so firstMessage is only ever the first user message. A harness member instead starts its bound external CLI harness directly: the prompt joins the member brief and firstMessage, the run carries no session id, and when the adapter declares a persistent streaming protocol on a supporting transport the run streams live progress into its own view where follow-up messages and cancellation stay available while the session lasts.',
    parameters: {
      squadId: { type: 'string', description: 'Squad the member belongs to. Required.' },
      memberId: { type: 'string', description: 'Member id to launch. Required.' },
      firstMessage: { type: 'string', description: 'Optional first message: the first user message for a DSH session member, or the task text appended after the member brief for a harness member. A harness member needs a brief or this message to have any task text.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args, exec) {
      const body = parseRunRequestBody({
        teamId: args.squadId,
        memberId: args.memberId,
        ...(args.firstMessage === undefined ? {} : { firstMessage: args.firstMessage }),
      })
      if (body === undefined) return invalidId('squads_run_member names one member of one squad')
      try {
        return json({ ok: true, run: await host.run(body, originOf(exec)) })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}

function originOf(exec: unknown): { parentSessionId?: string; callId?: string } | undefined {
  if (exec === null || typeof exec !== 'object') return undefined
  const record = exec as { agent?: { id?: unknown }; callId?: unknown }
  const parentSessionId = record.agent !== undefined && typeof record.agent.id === 'string' && record.agent.id !== '' ? record.agent.id : undefined
  const callId = typeof record.callId === 'string' && record.callId !== '' ? record.callId : undefined
  if (parentSessionId === undefined && callId === undefined) return undefined
  return {
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...(callId === undefined ? {} : { callId }),
  }
}

function buildRunSquadTool(host: AgentsToolHost): ToolDefinition {
  return defineTool({
    name: 'squads_run_squad',
    host: 'independent',
    description: 'Launch the Lead of one whole squad, and record the run. This is not free: it creates a session and spends API quota, and the Lead then works through the teams it composes. A DSH Lead receives the goal through the squad system-prompt context, never as a first message; a Harness Lead starts its external CLI process with the roster and goal in its prompt and keeps no DSH session or task board. The same definition and workspace checks refuse the run before any session exists, and a squad that pins no workspace runs in the Host default session directory.',
    parameters: {
      squadId: { type: 'string', description: 'Squad to lead. Required.' },
      goal: { type: 'string', description: 'What the squad must achieve, carried by the squad context. Omit to leave the Lead without a stated goal.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args) {
      const body = parseSquadRunRequestBody({
        teamId: args.squadId,
        ...(args.goal === undefined ? {} : { goal: args.goal }),
      })
      if (body === undefined) return invalidId('squads_run_squad names one squad')
      try {
        return json({ ok: true, run: await host.runSquad(body) })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}
