import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { installTeamWaterfall } from './host/waterfall.ts'
import { resolveTaskBoardActionSeat, resolveTaskBoardHostFace } from './core/contract.ts'
import { processTimers } from './core/timers.ts'
import {
  agentsLedgerPath,
  readAgentsLedger,
  resolveBindings,
  type BoundAgent,
  type TeamAgentBinding,
} from './host/bindings.ts'
import { platformSocket, teamSocketHeaders, teamSocketUrl, type SocketHandlers, type SocketLike } from './host/channel.ts'
import { DEFAULT_TOKEN_REF, resolveHostToken } from './host/credentials.ts'
import { createTeamExtension } from './host/extension.ts'
import { HubClient } from './host/hub-client.ts'
import { normalizeBindings, TeamSetup } from './host/setup.ts'
import type { TeamExtensionSummary, TeamSyncService } from './host/service.ts'
import { mountOnce } from './mount-once.ts'
import { makeTeamQuestionRoutes, type TeamWebServerFace } from './host/routes.ts'

export const PACKAGE_NAME = '@linxin666/dsh-client-ui-task-board-team'

/** Place this announcement immediately after the board's section. */
const SECTION_ORDER = 260

export const TEAM_TOOL_NAME = 'team_comment'

export const TEAM_GUIDANCE = '本机已安装 dsh-task-board-team 扩展（DSH Web GUI 任务看板的团队协作提供方）：把云端 team-hub 上指派给本机 dsh-agents 成员的 issue 领取为看板镜像卡并在本机执行，执行结算写回 hub，执行会话里的 ask_user_question 会转给团队审阅人回答；另注册 team_comment 工具供模型发表评论，评论里 @ 到本机 Agent 时会作为后续消息投递进会话。工具权限审批一律只在本机处理，绝不进入 hub。用户提到「团队任务 / team-hub / 领取团队 issue / 给团队留言」时即指本扩展，请据此协作。'

export interface TeamAgentBindingInput {
  memberId: string
  /** Empty falls back to the member's ledger name. */
  name?: string
}

export interface Config {
  enabled?: Volatile<boolean>
  announceToAgent?: Volatile<boolean>
  hubUrl?: Volatile<string>
  teamId?: Volatile<string>
  /** Empty falls back to the member team's workspace; claim nothing until a workspace resolves. */
  workspaceId?: Volatile<string>
  hostTokenRef?: Volatile<string>
  agents?: Volatile<TeamAgentBindingInput[]>
  hostname?: Volatile<string>
  /** Zero waits for the hub; a positive value returns the ask locally after that many minutes. */
  questionWaitMinutes?: Volatile<number>
}

export interface ConfigInput {
  enabled?: boolean
  announceToAgent?: boolean
  hubUrl?: string
  teamId?: string
  workspaceId?: string
  hostTokenRef?: string
  agents?: TeamAgentBindingInput[]
  hostname?: string
  questionWaitMinutes?: number
}

export const DEFAULT_ANNOUNCE_TO_AGENT = false

const AgentBindingSchema = z.object({
  memberId: z.string(),
  name: z.string().default(''),
})

export const Config: z<ConfigInput, Config> = z.object({
  enabled: z.boolean().default(true).volatile(),
  announceToAgent: z.boolean().default(false).volatile(),
  hubUrl: z.string().default('').volatile(),
  teamId: z.string().default('').volatile(),
  workspaceId: z.string().default('').volatile(),
  hostTokenRef: z.string().default(DEFAULT_TOKEN_REF).volatile(),
  agents: z.array(AgentBindingSchema).default([]).volatile(),
  hostname: z.string().default('').volatile(),
  questionWaitMinutes: z.number().default(0).volatile(),
})
export function readConfigField<T>(field: Volatile<T> | T | undefined, fallback: T): T {
  if (field === undefined) return fallback
  if (typeof field === 'object' && field !== null && typeof (field as { get?: unknown }).get === 'function') {
    return (field as Volatile<T>).get() as T
  }
  return field as T
}

export interface TeamProviderSettings {
  enabled: boolean
  announceToAgent: boolean
  hubUrl: string
  teamId: string
  workspaceId: string
  hostTokenRef: string
  agents: readonly TeamAgentBinding[]
  hostname: string
  questionWaitMinutes: number
}

export function resolveProviderSettings(config?: Config, hostname = ''): TeamProviderSettings {
  const bindings = readConfigField<TeamAgentBindingInput[]>(config?.agents, []).map(entry => ({
    memberId: typeof entry?.memberId === 'string' ? entry.memberId : '',
    ...(typeof entry?.name === 'string' && entry.name !== '' ? { name: entry.name } : {}),
  }))
  const configured = readConfigField(config?.hostname, '').trim()
  const rawWait = readConfigField(config?.questionWaitMinutes, 0)
  return {
    enabled: readConfigField(config?.enabled, true),
    announceToAgent: readConfigField(config?.announceToAgent, DEFAULT_ANNOUNCE_TO_AGENT),
    hubUrl: readConfigField(config?.hubUrl, '').trim(),
    teamId: readConfigField(config?.teamId, '').trim(),
    workspaceId: readConfigField(config?.workspaceId, '').trim(),
    hostTokenRef: readConfigField(config?.hostTokenRef, DEFAULT_TOKEN_REF).trim(),
    agents: normalizeBindings(bindings),
    hostname: configured === '' ? hostname : configured,
    questionWaitMinutes: typeof rawWait === 'number' && Number.isFinite(rawWait) ? Math.max(0, Math.trunc(rawWait)) : 0,
  }
}

interface SystemPromptFace {
  section(spec: { name: string; order: number; text: string | ((context: { scope?: unknown }) => string) }): () => void
}

interface ToolLookupFace {
  get(name: string, scope?: unknown): unknown
}

function resolveOptional<T>(ctx: Context, name: string): T | undefined {
  try {
    const get = (ctx as { get?: (service: string) => unknown }).get
    if (typeof get !== 'function') return undefined
    return get.call(ctx, name) as T | undefined
  } catch {
    return undefined
  }
}

/** Suppress guidance when team_comment is unavailable to the session. */
export function resolveAnnouncement(ctx: Context): string | undefined {
  const tools = resolveOptional<ToolLookupFace>(ctx, 'tools')
  if (tools === undefined || typeof tools.get !== 'function') return undefined
  try {
    return tools.get(TEAM_TOOL_NAME) === undefined ? undefined : TEAM_GUIDANCE
  } catch {
    return undefined
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Volatile updates reach only the owning fiber and do not remount it.
     * @mode emit
     */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}

async function resolveBoundAgents(settings: TeamProviderSettings): Promise<{ agents: BoundAgent[]; problems: string[] }> {
  const view = await readAgentsLedger(agentsLedgerPath())
  const resolved = resolveBindings(settings.agents, view)
  return {
    agents: resolved.agents,
    problems: [...(view.problem === undefined ? [] : [view.problem]), ...resolved.problems],
  }
}
export const apply = mountOnce(PACKAGE_NAME, applyImpl)

/** Mount inside a taskBoard dependency scope because plugin load order is not owned by this package. */
function applyImpl(ctx: Context, config?: Config): void {
  const fallbackHostname = platformHostname()
  const settings = (): TeamProviderSettings => resolveProviderSettings(config, fallbackHostname)

  let injection: ReturnType<Context['inject']> | undefined
  let mounted: string | undefined
  let liveService: TeamSyncService | undefined
  let disposeSection: (() => void) | undefined
  let routesInjection: ReturnType<Context['inject']> | undefined
  let announceLive = false
  let disposed = false

  const provider = (): TeamExtensionSummary | undefined => liveService?.summary()

  const setup = new TeamSetup({
    ctx,
    current: () => {
      const current = settings()
      return {
        hubUrl: current.hubUrl,
        teamId: current.teamId,
        agents: current.agents,
        hostname: current.hostname,
        tokenRef: current.hostTokenRef,
        questionWaitMinutes: current.questionWaitMinutes,
      }
    },
    provider,
    reload: () => { requestSync() },
  })

  /** Resolve the token per connection so rotation applies without remounting. */
  const connect = async (sinceSeq: number, handlers: SocketHandlers): Promise<SocketLike | undefined> => {
    const current = settings()
    if (current.hubUrl === '' || current.teamId === '') return undefined
    const token = await resolveHostToken(ctx, current.hostTokenRef)
    if (token === undefined) return undefined
    return platformSocket(teamSocketUrl(current.hubUrl, current.teamId, sinceSeq), handlers, teamSocketHeaders(token))
  }

  const requestRun = (taskId: string): void => {
    const seat = resolveTaskBoardActionSeat(ctx)
    if (seat === undefined) throw new Error('this board revision serves no action applier, so a claimed card cannot be started')
    seat.apply('team-run-' + taskId + '-' + String(Date.now()), { kind: 'run', taskId }, 'team-hub')
  }

  // Republish after a settings write so the card stops showing stale configuration.
  setup.onWrite = () => { liveService?.publishNow() }

  const teardownProvider = (): void => {
    const current = injection
    injection = undefined
    mounted = undefined
    if (current !== undefined) void current.dispose()
  }

  const sync = async (): Promise<void> => {
    if (disposed) return
    const next = settings()
    const wantAnnounce = next.enabled && next.announceToAgent
    if (wantAnnounce !== announceLive) {
      announceLive = wantAnnounce
      try { disposeSection?.() } catch { /* A failed section disposer must not block teardown. */ }
      disposeSection = undefined
      if (wantAnnounce) {
        const systemPrompt = resolveOptional<SystemPromptFace>(ctx, 'systemPrompt')
        const text = resolveAnnouncement(ctx)
        if (systemPrompt !== undefined && text !== undefined) {
          try {
            disposeSection = systemPrompt.section({ name: 'plugin:task-board-team', order: SECTION_ORDER, text })
          } catch {
            // A refused prompt section removes only the announcement.
          }
        }
      }
    }
    if (!next.enabled) {
      teardownProvider()
      return
    }
    const desired = JSON.stringify({
      hubUrl: next.hubUrl,
      teamId: next.teamId,
      hostTokenRef: next.hostTokenRef,
      agents: next.agents,
      hostname: next.hostname,
    })
    if (desired === mounted) return
    teardownProvider()
    mounted = desired
    injection = ctx.inject(['taskBoard'], (scope: Context) => {
      scope.effect(() => {
        const face = resolveTaskBoardHostFace(scope)
        if (face === undefined) {
          console.error('[dsh-task-board-team] the taskBoard service does not answer the registration contract')
          return () => {}
        }
        void setup.refreshToken().then(() => { liveService?.publishNow() }).catch(() => {})
        const dispose = face.registerExtension(createTeamExtension({
          hub: new HubClient({
            hubUrl: () => settings().hubUrl,
            teamId: () => settings().teamId,
            token: async () => await resolveHostToken(ctx, settings().hostTokenRef),
          }),
          settings: () => ({
            enabled: settings().enabled,
            hostname: settings().hostname,
            bindings: settings().agents,
            workspaceId: settings().workspaceId,
            questionWaitMinutes: settings().questionWaitMinutes,
          }),
          resolveAgents: async () => await resolveBoundAgents(settings()),
          connect,
          requestRun,
          actionSeat: () => resolveTaskBoardActionSeat(scope) !== undefined,
          configuration: () => ({
            hubUrl: settings().hubUrl,
            teamId: settings().teamId,
            hostname: settings().hostname,
            tokenConfigured: setup.tokenConfigured(),
            questionWaitMinutes: settings().questionWaitMinutes,
          }),
          timers: processTimers,
          enabled: () => settings().enabled,
          setup,
          onService: service => { liveService = service },
          log: (message, detail) => {
            if (detail === undefined) console.error('[dsh-task-board-team] ' + message)
            else console.error('[dsh-task-board-team] ' + message, detail)
          },
        }))
        return () => {
          liveService = undefined
          dispose()
        }
      }, 'task-board-team: provider registration')
    })
  }

  /** Serialize settings writes and volatile commits so they cannot race. */
  let chain: Promise<void> = Promise.resolve()
  const requestSync = (): void => {
    chain = chain.then(() => sync()).catch(error => { console.error('[dsh-task-board-team] sync failed', error) })
  }

  ctx.on('loader/volatile-update', () => { requestSync() })
  ctx.on('credentials/reference-updated', () => {
    void setup.refreshToken().then(() => {
      if (disposed) return
      liveService?.publishNow()
      if (liveService !== undefined && liveService.summary().connection.state !== 'online') {
        mounted = undefined
      }
      requestSync()
    }).catch(() => {
      if (!disposed) requestSync()
    })
  })

  installTeamWaterfall(ctx, () => liveService?.questions)

  routesInjection = ctx.inject(['webServer'], (scope: Context) => {
    scope.effect(() => {
      const webServer = (scope as unknown as { webServer?: TeamWebServerFace }).webServer
      if (webServer === undefined || typeof webServer.register !== 'function') return () => {}
      const disposers = makeTeamQuestionRoutes(() => liveService?.questions).map(route => webServer.register(route))
      return () => {
        for (const dispose of disposers) {
          try { dispose() } catch { /* route fiber already gone */ }
        }
      }
    }, 'task-board-team: ask routes')
  })

  ctx.effect(() => {
    requestSync()
    return () => {
      disposed = true
      const routes = routesInjection
      routesInjection = undefined
      if (routes !== undefined) void routes.dispose()
      teardownProvider()
      try { disposeSection?.() } catch { /* A failed section disposer must not block teardown. */ }
      disposeSection = undefined
    }
  }, 'task-board-team: provider lifecycle')
}

function platformHostname(): string {
  return process.env.HOSTNAME ?? process.env.COMPUTERNAME ?? 'dsh-host'
}
