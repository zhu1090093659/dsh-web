/**
 * Mirror the official Agent Teams selection onto LiangShen sessions: entering
 * the preset enables collaboration, and leaving a blank session restores the
 * choice this plugin made when the user has not changed it since.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AgentPresetRegistry } from '@deepseek-ai/dsh-agent-preset-registry'
import type { Session } from '@deepseek-ai/dsh-session'
import { LIANGSHEN_PRESET_ID } from './core/lever.ts'

export interface TeamModeFace {
  isEnabled(agent: Agent): boolean
  setEnabled(agent: Agent, enabled: boolean): Promise<void>
}

interface AgentsFace {
  get?(id: string): Agent | undefined
  list?(): Agent[]
}

interface SubagentsFace {
  rootOf?(agent: Agent): Agent
}

interface TeamModeSelection {
  seq: number
  enabled: boolean
}

export interface TeamAutostartOptions {
  active?: () => boolean
  warn?: (message: string) => void
}

function readService<T>(ctx: Context, name: string): T | undefined {
  try {
    return ctx.get(name) as T | undefined
  } catch {
    return undefined
  }
}

function teamService(ctx: Context): TeamModeFace | undefined {
  const service = readService<Partial<TeamModeFace>>(ctx, 'agentTeams')
  return service !== undefined
    && typeof service.isEnabled === 'function'
    && typeof service.setEnabled === 'function'
    ? service as TeamModeFace
    : undefined
}

/** The newest durable Team selection, including a historical task board default. */
export function readTeamModeSelection(session: Session): TeamModeSelection | undefined {
  const inherited = typeof session.inheritedEventCount === 'number' ? session.inheritedEventCount : 0
  let selection: TeamModeSelection | undefined
  for (const raw of session.snapshotEvents()) {
    const event = raw as unknown as { type: string, seq: number, data?: unknown }
    if (event.seq < inherited) continue
    if (event.type !== 'team/mode') continue
    const enabled = (event.data as { enabled?: unknown } | undefined)?.enabled
    if (typeof enabled === 'boolean') selection = { seq: event.seq, enabled }
  }
  return selection
}

export function isRootAgent(ctx: Context, agent: Agent): boolean {
  const subagents = readService<SubagentsFace>(ctx, 'subagents')
  if (subagents !== undefined && typeof subagents.rootOf === 'function') {
    try {
      return subagents.rootOf(agent) === agent
    } catch {
      return false
    }
  }
  return agent.session.header.origin !== 'subagent'
}

export function installTeamAutostart(ctx: Context, options: TeamAutostartOptions = {}): () => void {
  const active = options.active ?? (() => true)
  const warn = options.warn ?? (message => { ctx.logger?.warn?.(`dsh-liangshen: ${message}`) })
  /** Sequence of the team/mode event this plugin appended for an enabled session. */
  const owned = new Map<string, number>()

  const report = (error: unknown): void => {
    warn(`agent team mode switch failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const composedPreset = (agent: Agent): string | undefined => {
    const presets = readService<AgentPresetRegistry>(ctx, 'agentPresets')
    let composed: string | undefined
    try {
      composed = presets?.composedPreset(agent.ctx)
    } catch {
      composed = undefined
    }
    if (typeof composed === 'string') return composed
    return agent.session.header.agentPreset
  }

  const enable = async (agent: Agent): Promise<void> => {
    const teams = teamService(ctx)
    if (teams === undefined || !isRootAgent(ctx, agent) || teams.isEnabled(agent)) return
    const before = readTeamModeSelection(agent.session)
    let pending: Promise<void>
    try {
      pending = teams.setEnabled(agent, true)
    } catch (error) {
      report(error)
      return
    }
    const applied = readTeamModeSelection(agent.session)
    if (applied !== undefined && applied.enabled && (before === undefined || applied.seq > before.seq)) {
      owned.set(agent.id, applied.seq)
    }
    try {
      await pending
    } catch (error) {
      report(error)
    }
  }

  const revert = (agent: Agent): void => {
    const seq = owned.get(agent.id)
    if (seq === undefined) return
    owned.delete(agent.id)
    const teams = teamService(ctx)
    if (teams === undefined || !isRootAgent(ctx, agent) || !teams.isEnabled(agent)) return
    const selection = readTeamModeSelection(agent.session)
    // Only undo the selection this plugin made; a later user toggle stays theirs.
    if (selection === undefined || selection.seq !== seq || !selection.enabled) return
    try {
      void Promise.resolve(teams.setEnabled(agent, false)).catch(report)
    } catch (error) {
      report(error)
    }
  }

  const reconcile = (sessionId: string, preset: string): void => {
    if (!active()) return
    const agents = readService<Partial<AgentsFace>>(ctx, 'agents')
    const agent = agents?.get?.(sessionId)
    if (agent === undefined || composedPreset(agent) !== preset) return
    if (preset === LIANGSHEN_PRESET_ID) void enable(agent)
    else revert(agent)
  }

  const considerExisting = (agent: Agent): Promise<void> | undefined => {
    if (!active() || composedPreset(agent) !== LIANGSHEN_PRESET_ID) return undefined
    if (readTeamModeSelection(agent.session) !== undefined) return undefined
    return enable(agent)
  }

  const offSelected = ctx.on('agent-preset/selected', (sessionId, agentPreset) => {
    // The event fires inside the session append dispatch; appends cannot reenter it.
    queueMicrotask(() => { reconcile(String(sessionId), agentPreset) })
  })

  const offCreated = ctx.on('agent/created', async ({ agent }) => {
    await considerExisting(agent)
    return undefined
  })

  const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
    owned.delete(agent.id)
  })

  const agents = readService<Partial<AgentsFace>>(ctx, 'agents')
  for (const agent of agents?.list?.() ?? []) void considerExisting(agent)

  return () => {
    offSelected()
    offCreated()
    offDisposed()
  }
}
