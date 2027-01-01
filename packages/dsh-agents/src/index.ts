import type { Context, Volatile } from '@deepseek-ai/cordis'
import { AgentsError } from './core/errors.ts'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Workspace } from '@deepseek-ai/dsh-workspace/types'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { AGENTS_TOOL_GUIDANCE, AGENTS_TOOL_NAMES, buildAgentsTools } from './host/agent-tools.ts'
import { createLlmSquadDescriber } from './host/describe.ts'
import { AgentsDelegationRuntime } from './host/delegation.ts'
import { AGENTS_HARNESS_SERVICE, HarnessAdapterRegistry, type AgentsHarnessServiceFace } from './host/harness-adapter.ts'
import { HarnessHostService } from './host/harness-service.ts'
import { HarnessSubagentRuntime, type HarnessSubagentsFace } from './host/harness-subagent.ts'
import { LeadReportMonitor, type LeadSubagentsFace } from './host/lead-monitor.ts'
import type { HarnessSshFace } from './host/harness-ssh.ts'
import { agentsHomeDirectory } from './host/home.ts'
import { assembleIdentity, MemberSessionBindings, registerMemberPromptSeam, type MemberPromptRegistry } from './host/member-prompt.ts'
import { createAgentsTrust, makeAgentsRoutes } from './host/routes.ts'
import { captureConnection, type HostConnectionReader } from './host/connection-trust.ts'
import { createHostRunGateway, resolvePinnedPreset, type CommandDispatcherFace, type TypertGatewayFace, type WorkspaceRegistryFace } from './host/run-gateway.ts'
import { NativeAgentMirror } from './host/native-mirror.ts'
import { NativeLaunchCoordinator } from './host/native-launch.ts'
import { AGENTS_HARNESS_NATIVE_SERVICE, createAgentsHarnessNativeFace } from './host/remote-harness.ts'
import { AgentsHostService } from './host/service.ts'
import { readService } from './host/services.ts'
import { FormationService, type FormationUsageFace } from './host/formation-service.ts'
import { createScopedSkillBinder } from './host/formation-skills.ts'
import { createHostSessionMessenger } from './host/host-messaging.ts'
import { memberTargetHandle } from './host/team-delegate.ts'
import type { FormationToolHost } from './host/formation-tools.ts'
import type { FormationCandidate } from './core/formation.ts'
import type { TeamDefinition, MemberDefinition } from './protocol.ts'
import { PLUGIN_TOOL_SECTION_ORDERS, visibleToolText } from './tool-surface.ts'

export async function applyAgentPreset(ctx: Context, sessionId: string, presetId: string): Promise<void> {
  const agents = readService<{ get?(id: string): { ctx?: unknown } | undefined }>(ctx, 'agents', true)
  const presets = readService<{
    select?(agent: unknown, id: string): Promise<unknown>
    recompose?(agentCtx: unknown, id: string): Promise<unknown>
  }>(ctx, 'agentPresets', true)
  const agent = agents?.get?.(sessionId)
  if (agent === undefined) return
  if (typeof presets?.select === 'function') {
    try {
      await presets.select(agent, presetId)
    } catch (error) {
      const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
      if (code === 'agent-preset/locked') {
        warn(ctx, `[dsh-agents] session ${sessionId} preset is locked; skipped switching to ${presetId}`, error)
        return
      }
      throw error
    }
    return
  }
  if (agent.ctx !== undefined && typeof presets?.recompose === 'function') await presets.recompose(agent.ctx, presetId)
}

/** Optional Host faces degrade their feature instead of blocking the row. */
export const inject = ['systemPrompt', 'typertGateway', 'webServer']

export type ConfigInput = {
  enabled?: boolean
  announceToAgent?: boolean
  autoOpenTeamLive?: boolean
}

type ConfigField<T> = Volatile<T> | T

export interface Config {
  enabled?: ConfigField<boolean>
  announceToAgent?: ConfigField<boolean>
  autoOpenTeamLive?: ConfigField<boolean>
}

/** enabled reloads the row; announceToAgent and autoOpenTeamLive are volatile so commits reach the running fiber. */
export const Config: z<ConfigInput, Config> = z.object({
  enabled: z.boolean().default(true).description('Mount the agent squad ledger, its routes, the member-brief section, the squad tools, and the Team-mode switch a squad Lead needs.'),
  announceToAgent: z.boolean().default(false).volatile().description('Announce the squad tool surface to every agent through one system-prompt section. The section names only the tools this session can really see.'),
  autoOpenTeamLive: z.boolean().default(true).volatile().description('Open the Squad live right-sidebar tab when a subagent starts running in the on-screen session and the tab is not already shown.'),
})

export const DEFAULT_ENABLED = true

export const DEFAULT_ANNOUNCE_TO_AGENT = false

export const DEFAULT_AUTO_OPEN_TEAM_LIVE = true

function captureAgentsConnection(ctx: Context): HostConnectionReader {
  try {
    return captureConnection(ctx, 'dsh-agents: connection trust')
  } catch {
    return () => undefined
  }
}

/** Read volatile fields at use time because the Loader commits their references in place. */
function readConfigField<T>(field: ConfigField<T> | undefined, fallback: T): T {
  if (field === undefined) return fallback
  if (typeof field === 'object' && field !== null && typeof (field as { get?: unknown }).get === 'function') {
    return (field as Volatile<T>).get() as T
  }
  return field as T
}

export { agentsHomeDirectory }

export const SQUAD_CONTEXT_NAME = 'team:squad'

/** Fixed between subagent context and HARNESS_SOURCE because the Host no longer names this context. */
export const SQUAD_CONTEXT_ORDER = 125

export const AGENTS_TOOL_SECTION_NAME = 'plugin:agents'

export interface SquadContextRegistry {
  context(context: {
    name: string
    order: number
    required?: boolean
    text: (context: never) => string
  }): () => void
}

function resolveSystemPrompt(ctx: Context): MemberPromptRegistry | undefined {
  return (ctx as { systemPrompt?: MemberPromptRegistry }).systemPrompt
}

/** Resolve per call because the official registry initializes after apply. */
export function resolveWorkspaceRegistry(ctx: Context): WorkspaceRegistryFace | undefined {
  const registry = readService<WorkspaceRegistryFace>(ctx, 'workspaceRegistry')
  return registry !== undefined && typeof registry.list === 'function' ? registry : undefined
}

export function resolveCommandDispatcher(ctx: Context): CommandDispatcherFace | undefined {
  const commands = readService<CommandDispatcherFace>(ctx, 'commands', false)
  return commands !== undefined && typeof commands.execute === 'function' ? commands : undefined
}

/** Resolve per call so a late model provider can still serve descriptions. */
export function resolveLlm(ctx: Context): LlmRuntime | undefined {
  const llm = readService<{ stream?: unknown }>(ctx, 'llm', false)
  return llm !== undefined && typeof llm.stream === 'function' ? llm as unknown as LlmRuntime : undefined
}

export function resolveAgents(ctx: Context): { get(sessionId: string): Agent | undefined } | undefined {
  const agents = readService<{ get?: unknown }>(ctx, 'agents', false)
  return agents !== undefined && typeof agents.get === 'function' ? agents as { get(sessionId: string): Agent | undefined } : undefined
}

interface AgentsToolRegistry {
  register(definition: ToolDefinition): () => void
  get?(name: string, scope?: unknown): unknown
}

/** Optional registry: the row keeps routes and prompts when tools are unavailable. */
export function resolveToolRegistry(ctx: Context): AgentsToolRegistry | undefined {
  const registry = readService<AgentsToolRegistry>(ctx, 'tools')
  return registry !== undefined && typeof registry.register === 'function' ? registry : undefined
}

function lookupOf(registry: AgentsToolRegistry | undefined): { get(name: string, scope?: unknown): unknown } | undefined {
  return registry !== undefined && typeof registry.get === 'function' ? { get: registry.get.bind(registry) } : undefined
}

export interface TeamModeFace {
  isEnabled(caller: Agent): boolean
  setEnabled(agent: Agent, enabled: boolean, signal?: AbortSignal): Promise<void>
}

/** Resolve per use so a disabled Team service cannot block this row. */
export function resolveTeamMode(ctx: Context): TeamModeFace | undefined {
  const teams = readService<Partial<TeamModeFace>>(ctx, 'agentTeams', false)
  return teams !== undefined && typeof teams.setEnabled === 'function' && typeof teams.isEnabled === 'function'
    ? teams as TeamModeFace
    : undefined
}

function resolveTypertGateway(ctx: Context): TypertGatewayFace | undefined {
  return (ctx as { typertGateway?: TypertGatewayFace }).typertGateway
}

/** Use a context because a complete preset drops untagged sections. */
export function registerSquadPromptContext(
  registry: SquadContextRegistry,
  readText: (sessionId: string | undefined) => string,
): () => void {
  return registry.context({
    name: SQUAD_CONTEXT_NAME,
    order: SQUAD_CONTEXT_ORDER,
    required: true,
    text: (context: never) => readText(assembleIdentity(context).sessionId),
  })
}

/** Cordis exposes provide on the context or its reflect face; a strict test context may expose only the latter. */
function tryProvideService(ctx: Context, name: string, value: unknown): (() => void) | undefined {
  try {
    const provide = (ctx as { provide?: unknown }).provide
    if (typeof provide === 'function') return (provide as (name: string, value: unknown) => () => void).call(ctx, name, value)
  } catch {
    // Fall through to the reflect face.
  }
  try {
    const holder = ctx as unknown as Record<string | symbol, unknown>
    const services = (holder[Symbol.for('cordis.services')] ?? holder['reflect']) as { provide?: (name: string, value: unknown) => () => void } | undefined
    if (typeof services?.provide === 'function') return services.provide(name, value)
  } catch {
    // The deployment serves no provide face.
  }
  return undefined
}

/** An inject-enforcing context refuses property reads it did not declare; treat a refusal as no inject. */
function optionalInject(ctx: Context): ((names: string[], callback: (scope: Context) => unknown) => { dispose?: () => unknown }) | undefined {
  try {
    const inject = (ctx as { inject?: unknown }).inject
    if (typeof inject === 'function') {
      return inject as (names: string[], callback: (scope: Context) => unknown) => { dispose?: () => unknown }
    }
  } catch {
    // Fall through to no injection.
  }
  return undefined
}

function warn(ctx: Context, message: string, error?: unknown): void {
  try {
    const logger = (ctx as { logger?: { warn?: (...args: unknown[]) => void } }).logger
    if (typeof logger?.warn === 'function') logger.warn(message, error)
    else console.warn(message, error)
  } catch {
    console.warn(message, error)
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Loader event shape declared locally so it merges without a package dependency.
     * @mode emit
     */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}

export function apply(ctx: Context, config?: Config): void {
  if (readConfigField(config?.enabled, DEFAULT_ENABLED) !== true) return
  const connection = captureAgentsConnection(ctx)
  const abort = new AbortController()
  const workspaces = (): WorkspaceRegistryFace | undefined => resolveWorkspaceRegistry(ctx)
  const gateway = createHostRunGateway({
    ...(resolveTypertGateway(ctx) === undefined ? {} : { gateway: resolveTypertGateway(ctx) }),
    ...(resolveCommandDispatcher(ctx) === undefined ? {} : { commands: resolveCommandDispatcher(ctx) }),
    ...(resolveAgents(ctx) === undefined ? {} : { agents: resolveAgents(ctx) }),
    signal: abort.signal,
  })
  /** Switch after the run record is durable; agent/created fires before it exists. */
  const enableTeamMode = (sessionId: string): void => {
    try {
      const agent = resolveAgents(ctx)?.get(sessionId)
      if (agent === undefined) {
        warn(ctx, '[dsh-agents] squad Lead session ' + sessionId + ' has no live agent; the native task board stays off for this run')
        return
      }
      const teams = resolveTeamMode(ctx)
      if (teams === undefined) {
        warn(ctx, '[dsh-agents] this deployment serves no agentTeams service; squad Lead session ' + sessionId + ' opens without the native task board')
        return
      }
      if (teams.isEnabled(agent)) return
      void teams.setEnabled(agent, true).catch((error: unknown) => {
        warn(ctx, '[dsh-agents] the native Team service refused to enable Team mode for squad Lead session ' + sessionId, error)
      })
    } catch (error) {
      warn(ctx, '[dsh-agents] the Team-mode switch failed for squad Lead session ' + sessionId, error)
    }
  }
  const adapterRegistry = new HarnessAdapterRegistry()
  const harnessService = new HarnessHostService({
    adapters: adapterRegistry,
    ssh: () => readService<HarnessSshFace>(ctx, 'dshSsh', true),
  })
  const harnessSubagents = new HarnessSubagentRuntime({
    profiles: () => harnessService.profiles(),
    adapters: adapterRegistry,
    startRun: (profile, input) => harnessService.startRun(profile, input),
    supportsProtocol: profile => harnessService.supportsProtocol(profile),
    openSession: (profile, options) => harnessService.openSession(profile, options),
    runTurn: (sessionId, prompt, signal) => harnessService.runSessionTurn(sessionId, prompt, signal),
    cancelSession: id => harnessService.cancelSession(id),
    closeSession: id => harnessService.closeSession(id),
    tagActivation: (query, name) => harnessService.tagSessionActivation(query, name),
    subagents: () => readService<HarnessSubagentsFace>(ctx, 'subagents', true),
    tools: () => resolveToolRegistry(ctx),
    warn: (message, error) => warn(ctx, '[dsh-agents] ' + message, error),
  })
  const service = new AgentsHostService({
    dir: agentsHomeDirectory(),
    gateway,
    workspaces,
    describer: createLlmSquadDescriber(() => resolveLlm(ctx)),
    onSquadRun: (run) => { if (run.sessionId !== undefined) enableTeamMode(run.sessionId) },
    harness: harnessService,
  })
  const memberSessions = new MemberSessionBindings()
  const delegation = new AgentsDelegationRuntime({
    view: () => service.promptView(),
    harness: () => harnessService,
    harnessStarter: () => harnessSubagents,
    hasOwnAdapter: adapterId => adapterRegistry.get(adapterId) !== undefined,
    subagents: () => readService<HarnessSubagentsFace>(ctx, 'subagents', true),
    resolvePreset: preset => resolvePinnedPreset(gateway, preset),
    bindMemberSession: binding => memberSessions.bind(binding),
  })
  const teamContext = (sessionId: string | undefined): string => {
    let teamMode = false
    try {
      const agent = sessionId === undefined ? undefined : resolveAgents(ctx)?.get(sessionId)
      const teams = resolveTeamMode(ctx)
      if (agent !== undefined && teams !== undefined) {
        let root = agent.session.header.parentSession === undefined
        const subagents = readService<HarnessSubagentsFace>(ctx, 'subagents', true)
        if (subagents?.rootOf !== undefined) {
          try { root = subagents.rootOf(agent) === agent } catch { /* keep the parentSession fallback */ }
        }
        if (root) teamMode = teams.isEnabled(agent)
      }
    } catch {
      teamMode = false
    }
    return service.teamContext(sessionId, teamMode)
  }

  let formationRef: FormationService | undefined
  const requireFormations = (): FormationService => {
    if (formationRef === undefined) throw new AgentsError('formation-unavailable', 'the formation service is not mounted')
    return formationRef
  }
  const formationsToolFace: FormationToolHost = {
    listPresets: () => requireFormations().listPresets(),
    listViews: () => requireFormations().listViews(),
    getView: id => requireFormations().getView(id),
    start: (input, context) => requireFormations().start(input, context),
    step: (input, context) => requireFormations().step(input, context),
    debrief: (input, context) => requireFormations().debrief(input, context),
  }

  ctx.effect(() => {
    const disposers: Array<() => void> = []
    try {
      // Mount with a named ledger failure so routes answer without touching the file.
      try {
        void service.state
      } catch (error) {
        warn(ctx, '[dsh-agents] the squad ledger is unusable; every route answers with its named failure and the file is left untouched', error)
      }
      const isTrusted = createAgentsTrust(connection)
      const invalidateDiscovery = (): void => { service.invalidateDiscovery() }
      disposers.push(ctx.on('llm/models-updated', invalidateDiscovery))
      disposers.push(ctx.on('llm/adapters-updated', invalidateDiscovery))
      const nativeMirror = new NativeAgentMirror({
        harness: harnessService,
        getService: name => readService(ctx, name, true),
        emit: (event, ...args) => {
          try {
            // ctx.root string read fails strict inject checks; root lives on the Context.root symbol.
            const rootCtx = (ctx as unknown as Record<symbol, unknown>)[Symbol.for('cordis.root')] as { emit?: (name: string, ...rest: unknown[]) => void } | undefined
            const target = rootCtx ?? (ctx as unknown as { emit?: (name: string, ...rest: unknown[]) => void })
            if (typeof target.emit === 'function') target.emit(event, ...args)
          } catch (error) {
            warn(ctx, '[dsh-agents] native mirror event emit failed', error)
          }
        },
        dir: agentsHomeDirectory(),
        warn: (message, error) => warn(ctx, '[dsh-agents] ' + message, error),
      })
      const nativeLaunch = new NativeLaunchCoordinator({
        service,
        harness: harnessService,
        mirror: nativeMirror,
        applyPreset: (sessionId, presetId) => applyAgentPreset(ctx, sessionId, presetId),
      })
      const disposeNativeService = tryProvideService(ctx, AGENTS_HARNESS_NATIVE_SERVICE, createAgentsHarnessNativeFace({ harness: harnessService, mirror: nativeMirror }))
      if (disposeNativeService !== undefined) disposers.push(disposeNativeService)
      disposers.push(() => { nativeMirror.dispose() })
      const tracksLeadReport = (leadSessionId: string): boolean => {
        try {
          const agent = resolveAgents(ctx)?.get(leadSessionId)
          if (agent === undefined) return false
          return resolveTeamMode(ctx)?.isEnabled(agent) === true
        } catch {
          return false
        }
      }
      const leadMonitor = new LeadReportMonitor({
        agents: () => resolveAgents(ctx),
        subagents: () => readService<LeadSubagentsFace>(ctx, 'subagents', true),
        tracksLead: tracksLeadReport,
        log: (message, detail) => warn(ctx, '[dsh-agents] ' + message, detail),
      })
      disposers.push(() => { leadMonitor.dispose() })
      const memberCandidate = (team: TeamDefinition, member: MemberDefinition, teams: readonly TeamDefinition[]): FormationCandidate => {
        let adapter: string | undefined
        if (member.harness !== undefined) {
          try { adapter = harnessService.get(member.harness)?.adapter } catch { adapter = undefined }
        }
        return {
          target: memberTargetHandle(team, member, { teams }),
          name: member.name,
          runtime: member.harness !== undefined ? 'harness' : 'dsh',
          ...(member.harness === undefined ? {} : { harness: member.harness }),
          ...(adapter === undefined ? {} : { adapter }),
          ...(member.preset === undefined ? {} : { preset: member.preset }),
          ...(member.model === undefined ? {} : { model: member.model }),
          ...(member.brief === undefined ? {} : { brief: member.brief }),
        }
      }
      const formationService = new FormationService({
        dir: agentsHomeDirectory(),
        asks: {
          openAsk: input => leadMonitor.openAsk(input),
          closeAsk: (askId, reason) => leadMonitor.closeAsk(askId, reason),
        },
        usage: () => {
          const face = readService<FormationUsageFace>(ctx, 'dshUsage', false)
          return face !== undefined && typeof face.spendSince === 'function' ? face : undefined
        },
        skillBinder: createScopedSkillBinder(ctx),
        resolveAgent: sessionId => resolveAgents(ctx)?.get(sessionId),
        messenger: createHostSessionMessenger({
          agents: () => resolveAgents(ctx),
          gateway,
          warn: (message, detail) => warn(ctx, '[dsh-agents] ' + message, detail),
        }),
        resolveWorkspaceRoot: ({ squadId, cwd, leadSessionId }) => {
          if (cwd !== undefined && cwd.trim() !== '') return cwd
          if (squadId !== undefined) {
            const team = service.promptView().teams.find(candidate => candidate.id === squadId || candidate.name === squadId)
            if (team?.workspaceId !== undefined) {
              const dir = service.workspaceDirectory(team.workspaceId)
              if (dir !== undefined) return dir
            }
          }
          if (leadSessionId !== undefined) {
            const c = resolveAgents(ctx)?.get(leadSessionId)?.session.header.cwd
            if (typeof c === 'string' && c.trim() !== '') return c
          }
          return undefined
        },
        resolveCandidates: ({ squadId, explicit }) => {
          const view = service.promptView()
          const team = squadId === undefined ? undefined : view.teams.find(candidate => candidate.id === squadId || candidate.name === squadId)
          if (squadId !== undefined && team === undefined) {
            return { reason: 'no squad matches "' + squadId + '"', code: 'team-not-found' as const }
          }
          if (explicit !== undefined) {
            return { candidates: [...explicit], ...(team !== undefined ? { squadName: team.name } : {}) }
          }
          if (team === undefined) return { reason: 'pass squadId or explicit candidates to plan a formation' }
          return {
            candidates: team.members.map(member => memberCandidate(team, member, view.teams)),
            squadName: team.name,
          }
        },
        lookupExtraTarget: (ref) => {
          const raw = ref.trim()
          if (raw === '') return undefined
          try {
            const profileName = raw.startsWith('harness:') ? raw.slice('harness:'.length) : raw
            const matches = harnessService.profiles().filter(profile => profile.enabled && (profile.id === profileName || profile.name === profileName))
            const profile = matches.length === 1 ? matches[0] : undefined
            if (profile !== undefined) {
              return {
                target: 'harness:' + profile.id,
                name: profile.name,
                runtime: 'harness' as const,
                harness: profile.id,
                adapter: profile.adapter,
                ...(profile.model === undefined ? {} : { model: profile.model }),
                ...(profile.description === undefined ? {} : { brief: profile.description }),
              }
            }
          } catch {
            // Harness ledger is optional during early mount.
          }
          const teams = service.promptView().teams
          for (const team of teams) {
            const member = team.members.find(candidate => candidate.id === raw)
            if (member !== undefined) return memberCandidate(team, member, teams)
          }
          return undefined
        },
        log: (message, detail) => warn(ctx, '[dsh-agents] ' + message, detail),
      })
      formationRef = formationService
      disposers.push(() => {
        formationService.dispose()
        if (formationRef === formationService) formationRef = undefined
      })
      const injectForBudget = optionalInject(ctx)
      if (injectForBudget !== undefined) {
        try {
          const subscription = injectForBudget.call(ctx, ['dshUsage'], (scope: Context) => {
            scope.effect(() => {
              formationService.refreshUsageFeed()
              return () => undefined
            }, 'dsh-agents: formation budget spend feed')
          })
          disposers.push(() => { void subscription.dispose?.() })
        } catch {
          // Budget feed attaches lazily on tool calls when inject is unavailable.
        }
      }
      disposers.push(ctx.on('subagent/start', (info) => { leadMonitor.handleSubagentStart(info) }))
      disposers.push(ctx.on('subagent/end', (info) => { leadMonitor.handleSubagentEnd(info) }))
      disposers.push(ctx.on('user-questions/request', (request, next) => leadMonitor.interceptQuestion(request, next)))
      for (const route of makeAgentsRoutes(service, isTrusted, nativeLaunch, leadMonitor, formationsToolFace)) disposers.push(ctx.webServer.register(route))
      void nativeMirror.restore().catch((error: unknown) => { warn(ctx, '[dsh-agents] native mirror restore failed', error) })
      const systemPrompt = resolveSystemPrompt(ctx)
      if (systemPrompt !== undefined) {
        // Read the ledger and active teammate bindings at assemble time so edits apply on the next turn.
        disposers.push(registerMemberPromptSeam(systemPrompt, () => ({
          ...service.promptView(),
          delegatedSessions: memberSessions.snapshot(),
        })))
        const squadRegistry = systemPrompt as unknown as SquadContextRegistry
        if (typeof squadRegistry.context === 'function') {
          disposers.push(registerSquadPromptContext(squadRegistry, teamContext))
        } else {
          warn(ctx, '[dsh-agents] this deployment serves no systemPrompt.context; a squad Lead stays unaware of its roster')
        }
      } else {
        warn(ctx, '[dsh-agents] this deployment serves no systemPrompt service; member briefs and the squad context stay un-injected')
      }

    } catch (error) {
      for (const dispose of disposers.splice(0)) dispose()
      service.dispose()
      throw error
    }
    return () => {
      abort.abort()
      for (const dispose of disposers.splice(0)) dispose()
      service.dispose()
    }
  }, 'dsh-agents: host ledger, routes, member brief and squad context')

  // Harness sub-plugins register adapters here; each enabled profile becomes a subagent provider and tool.
  ctx.effect(() => {
    const disposers: Array<() => void> = []
    try {
      const face: AgentsHarnessServiceFace = {
        apiVersion: 1,
        registerAdapter: adapter => adapterRegistry.register(adapter),
        adapterIds: () => adapterRegistry.list().map(adapter => adapter.id),
      }
      const disposeService = tryProvideService(ctx, AGENTS_HARNESS_SERVICE, face)
      if (disposeService !== undefined) disposers.push(disposeService)
      disposers.push(adapterRegistry.onChange(() => { harnessSubagents.sync() }))
      disposers.push(harnessService.onChange(() => { harnessSubagents.sync() }))
      const inject = optionalInject(ctx)
      if (inject !== undefined) {
        const injection = inject.call(ctx, ['subagents'], (scope: Context) => {
          scope.effect(() => {
            harnessSubagents.attachSubagents(readService<HarnessSubagentsFace>(scope, 'subagents', true))
            return () => { harnessSubagents.attachSubagents(undefined) }
          }, 'dsh-agents: harness subagent providers')
        })
        disposers.push(() => { void injection.dispose?.() })
      } else {
        harnessSubagents.attachSubagents(readService<HarnessSubagentsFace>(ctx, 'subagents', true))
        harnessSubagents.sync()
      }
    } catch (error) {
      for (const dispose of disposers.splice(0).reverse()) dispose()
      harnessSubagents.dispose()
      harnessService.dispose()
      throw error
    }
    return () => {
      for (const dispose of disposers.splice(0).reverse()) dispose()
      harnessSubagents.dispose()
      harnessService.dispose()
    }
  }, 'dsh-agents: harness profiles, adapters and subagent providers')

  // A later agent announcement covers resumed or repeated creation.
  ctx.effect(() => {
    const dispose = ctx.on('agent/created', ({ agent }) => {
      try {
        if (agent.session.header.parentSession !== undefined) return undefined
        if (!service.leadsSquadRun(agent.id)) return undefined
        enableTeamMode(agent.id)
      } catch (error) {
        warn(ctx, '[dsh-agents] the Team-mode switch failed while this session was being announced', error)
      }
      return undefined
    })
    return () => { dispose() }
  }, 'dsh-agents: native team mode for an announced squad Lead')

  // Own tool and announcement cleanup in one effect so unload releases both.
  let disposeSection: (() => void) | undefined
  ctx.effect(() => {
    const registry = resolveToolRegistry(ctx)
    const disposers = registry === undefined ? [] : buildAgentsTools(service, { delegate: (request, context) => delegation.delegate(request, context) }, formationsToolFace).map(tool => registry.register(tool))
    return () => {
      for (const dispose of disposers.splice(0)) dispose()
      disposeSection?.()
      disposeSection = undefined
    }
  }, 'dsh-agents: squad tools')

  let announced: boolean | undefined
  const sync = (): void => {
    const announceToAgent = readConfigField(config?.announceToAgent, DEFAULT_ANNOUNCE_TO_AGENT)
    if (announced === announceToAgent) return
    announced = announceToAgent
    if (disposeSection !== undefined) {
      disposeSection()
      disposeSection = undefined
    }
    const systemPrompt = resolveSystemPrompt(ctx)
    if (!announceToAgent || systemPrompt === undefined) return
    disposeSection = systemPrompt.section({
      name: AGENTS_TOOL_SECTION_NAME,
      order: PLUGIN_TOOL_SECTION_ORDERS.agents,
      // Render guidance only while at least one described tool is visible.
      text: visibleToolText(lookupOf(resolveToolRegistry(ctx)), AGENTS_TOOL_NAMES, AGENTS_TOOL_GUIDANCE),
    })
  }
  // The Loader updates the held reference in place, so no remount is needed.
  ctx.on('loader/volatile-update', () => { sync() })
  sync()
}

export type { Workspace, WorkspaceRegistryFace }
