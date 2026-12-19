import { describe, expect, it } from 'vitest'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { LIANGSHEN_PRESET_ID } from '../src/core/lever.ts'
import { installTeamAutostart, readTeamModeSelection } from '../src/team-mode.ts'

interface RecordedEvent {
  type: string
  seq: number
  data?: unknown
}

interface FakeSession {
  id: string
  header: { origin?: string, agentPreset?: string }
  inheritedEventCount?: number
  snapshotEvents(): readonly RecordedEvent[]
  append(type: string, data: unknown): RecordedEvent
}

interface FakeAgent {
  id: string
  ctx: { agentId: string }
  session: FakeSession
}

type Listener = (...args: any[]) => unknown

function createSession(id: string, header: FakeSession['header'] = {}): FakeSession {
  const events: RecordedEvent[] = []
  return {
    id,
    header,
    snapshotEvents: () => events,
    append(type: string, data: unknown) {
      const event = { type, seq: events.length, data }
      events.push(event)
      return event
    },
  }
}

function createAgent(id: string, preset: string, header: FakeSession['header'] = {}): FakeAgent {
  return {
    id,
    ctx: { agentId: id },
    session: createSession(id, { agentPreset: preset, ...header }),
  }
}

interface HostOptions {
  withTeams?: boolean
  withSubagents?: boolean
  active?: () => boolean
}

function createHost(options: HostOptions = {}) {
  const agents = new Map<string, FakeAgent>()
  const composed = new Map<string, string>()
  const listeners = new Map<string, Listener[]>()
  const warnings: string[] = []
  const team = {
    enabled: new Set<string>(),
    isEnabled(agent: FakeAgent) { return team.enabled.has(agent.id) },
    setEnabled(agent: FakeAgent, enabled: boolean) {
      agent.session.append('team/mode', { enabled })
      if (enabled) team.enabled.add(agent.id)
      else team.enabled.delete(agent.id)
      return Promise.resolve()
    },
  }
  const roots = new Map<string, FakeAgent>()
  const ctx = {
    get(name: string) {
      if (name === 'agents') {
        return { get: (id: string) => agents.get(id), list: () => [...agents.values()] }
      }
      if (name === 'agentPresets') {
        return { composedPreset: (agentCtx: { agentId: string }) => composed.get(agentCtx.agentId) }
      }
      if (name === 'agentTeams') return options.withTeams === false ? undefined : team
      if (name === 'subagents') {
        return options.withSubagents === false
          ? undefined
          : { rootOf: (agent: FakeAgent) => roots.get(agent.id) ?? agent }
      }
      return undefined
    },
    on(event: string, listener: Listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => { listeners.set(event, (listeners.get(event) ?? []).filter(entry => entry !== listener)) }
    },
    logger: { warn: (message: string) => { warnings.push(message) } },
  }
  const host = {
    ctx: ctx as unknown as Context,
    agents,
    composed,
    team,
    roots,
    warnings,
    register(agent: FakeAgent, preset = agent.session.header.agentPreset ?? 'standard') {
      agents.set(agent.id, agent)
      composed.set(agent.id, preset)
      return agent as unknown as Agent
    },
    async emit(event: string, ...args: unknown[]) {
      for (const listener of [...(listeners.get(event) ?? [])]) await listener(...args)
    },
    async selected(agent: FakeAgent, preset: string) {
      composed.set(agent.id, preset)
      await host.emit('agent-preset/selected', agent.id, preset)
      await settle()
    },
  }
  return host
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 16; turn += 1) await Promise.resolve()
}

function lastTeamModeEvent(agent: FakeAgent): RecordedEvent | undefined {
  let last: RecordedEvent | undefined
  for (const event of agent.session.snapshotEvents()) {
    if (event.type === 'team/mode') last = event
  }
  return last
}

function install(host: ReturnType<typeof createHost>, options: HostOptions = {}) {
  return installTeamAutostart(host.ctx, {
    ...(options.active === undefined ? {} : { active: options.active }),
    warn: message => { host.warnings.push(message) },
  })
}

describe('liangshen official Agent Teams autostart', () => {
  it('operator gets official Agent Teams enabled when a blank session switches to LiangShen mode', async () => {
    // Given a root session composed under another preset and a mounted Team service
    const host = createHost()
    const agent = host.register(createAgent('session-1', 'standard'))
    install(host)
    // When the session selects the LiangShen preset
    await host.selected(agent, LIANGSHEN_PRESET_ID)
    // Then Team mode is recorded as enabled for that session
    expect(readTeamModeSelection(agent.session)).toMatchObject({ enabled: true })
    expect(host.team.enabled.has(agent.id)).toBe(true)
  })

  it('operator gets official Agent Teams enabled when a new LiangShen session is created', async () => {
    // Given a root agent composed under LiangShen with no recorded Team choice
    const host = createHost()
    const agent = host.register(createAgent('session-2', LIANGSHEN_PRESET_ID))
    install(host)
    // When the host announces the created agent
    await host.emit('agent/created', { agent, source: 'startup' })
    await settle()
    // Then the session's newest Team selection is enabled
    expect(readTeamModeSelection(agent.session)).toMatchObject({ enabled: true })
  })

  it('operator keeps a recorded Team mode off when a LiangShen session resumes', async () => {
    // Given a LiangShen session whose log records the user turning Team mode off
    const host = createHost()
    const agent = host.register(createAgent('session-3', LIANGSHEN_PRESET_ID))
    agent.session.append('team/mode', { enabled: false })
    install(host)
    // When the host announces the resumed agent
    await host.emit('agent/created', { agent, source: 'resume' })
    await settle()
    // Then the plugin appends no Team selection of its own
    const selections = agent.session.snapshotEvents().filter(event => event.type === 'team/mode')
    expect(selections.map(event => event.data)).toEqual([{ enabled: false }])
  })

  it('operator gets the plugin auto-enabled Team mode reversed when switching away from LiangShen', async () => {
    // Given a blank session whose Team mode was enabled by switching to LiangShen
    const host = createHost()
    const agent = host.register(createAgent('session-4', 'standard'))
    install(host)
    await host.selected(agent, LIANGSHEN_PRESET_ID)
    expect(host.team.enabled.has(agent.id)).toBe(true)
    // When the preset is switched back before the session starts
    await host.selected(agent, 'standard')
    // Then the session records Team mode off again
    expect(readTeamModeSelection(agent.session)).toMatchObject({ enabled: false })
    expect(host.team.enabled.has(agent.id)).toBe(false)
  })

  it('operator keeps a manual Team choice made after auto-enable when switching away', async () => {
    // Given a blank session auto-enabled by LiangShen, then toggled off and on by the user
    const host = createHost()
    const agent = host.register(createAgent('session-5', 'standard'))
    install(host)
    await host.selected(agent, LIANGSHEN_PRESET_ID)
    agent.session.append('team/mode', { enabled: false })
    agent.session.append('team/mode', { enabled: true })
    host.team.enabled.add(agent.id)
    const before = lastTeamModeEvent(agent)
    // When the preset switches away
    await host.selected(agent, 'standard')
    // Then the user's latest selection is left untouched
    const after = lastTeamModeEvent(agent)
    expect(after).toEqual(before)
    expect(readTeamModeSelection(agent.session)).toMatchObject({ enabled: true })
  })

  it('operator keeps a manual Team mode off after auto-enable when switching away', async () => {
    // Given a blank session auto-enabled by LiangShen, then turned off by the user
    const host = createHost()
    const agent = host.register(createAgent('session-6', 'standard'))
    install(host)
    await host.selected(agent, LIANGSHEN_PRESET_ID)
    agent.session.append('team/mode', { enabled: false })
    host.team.enabled.delete(agent.id)
    const eventsBefore = agent.session.snapshotEvents().length
    // When the preset switches away
    await host.selected(agent, 'standard')
    // Then the plugin appends no further Team selection
    expect(agent.session.snapshotEvents().length).toBe(eventsBefore)
    expect(readTeamModeSelection(agent.session)).toMatchObject({ enabled: false })
  })

  it('operator without an agentTeams service keeps preset switching inert and quiet', async () => {
    // Given a host that serves no official agentTeams service
    const host = createHost({ withTeams: false })
    const agent = host.register(createAgent('session-7', 'standard'))
    install(host)
    // When the session switches to LiangShen
    await host.selected(agent, LIANGSHEN_PRESET_ID)
    // Then no Team selection is written and no failure is reported
    expect(readTeamModeSelection(agent.session)).toBeUndefined()
    expect(host.warnings).toEqual([])
  })

  it('operator gets no Team selection on a subagent child through root ownership', async () => {
    // Given a subagent agent whose tree root is another live agent
    const host = createHost()
    const root = host.register(createAgent('session-8', LIANGSHEN_PRESET_ID))
    const child = host.register(createAgent('session-8-child', LIANGSHEN_PRESET_ID))
    host.roots.set(child.id, root)
    install(host)
    // When the child agent is created under the LiangShen composition
    await host.emit('agent/created', { agent: child, source: 'startup' })
    await settle()
    // Then the child session records no Team selection
    expect(readTeamModeSelection(child.session)).toBeUndefined()
  })

  it('operator gets no Team selection on a subagent child without a root service', async () => {
    // Given a host without the subagent service and an agent marked as a subagent
    const host = createHost({ withSubagents: false })
    host.register(createAgent('session-9', LIANGSHEN_PRESET_ID, { origin: 'subagent' }))
    // When the plugin installs and the agent/created edge fires
    install(host)
    await host.emit('agent/created', { agent: host.agents.get('session-9'), source: 'startup' })
    await settle()
    // Then the child session records no Team selection
    expect(host.team.enabled.size).toBe(0)
  })

  it('operator gets a stale preset switch ignored while the session runs another preset', async () => {
    // Given a session already recomposed back to another preset
    const host = createHost()
    const agent = host.register(createAgent('session-10', 'standard'))
    install(host)
    // When a delayed LiangShen selection event is observed
    await host.emit('agent-preset/selected', agent.id, LIANGSHEN_PRESET_ID)
    await settle()
    // Then the mismatch leaves Team mode untouched
    expect(readTeamModeSelection(agent.session)).toBeUndefined()
  })

  it('operator gets no Team selection while the plugin is disabled', async () => {
    // Given a plugin switched off by its configuration
    const host = createHost({ active: () => false })
    const agent = host.register(createAgent('session-11', 'standard'))
    install(host, { active: () => false })
    // When the session switches to LiangShen
    await host.selected(agent, LIANGSHEN_PRESET_ID)
    // Then Team mode stays off
    expect(readTeamModeSelection(agent.session)).toBeUndefined()
  })

 it('operator gets an existing LiangShen agent enabled when the plugin activates', async () => {
    // Given a live LiangShen agent that recorded no Team choice before the plugin loaded
    const host = createHost()
    const agent = host.register(createAgent('session-12', LIANGSHEN_PRESET_ID))
    // When the plugin installs its autostart hooks
    install(host)
    await settle()
    // Then the existing session receives Team mode enabled
    expect(readTeamModeSelection(agent.session)).toMatchObject({ enabled: true })
  })

  it('operator gets a seeded session its own Team selection even when the inherited prefix records one', async () => {
    // Given a seeded session whose inherited prefix records Team mode on
    const host = createHost()
    const agent = host.register(createAgent('session-13', LIANGSHEN_PRESET_ID))
    agent.session.append('team/mode', { enabled: true })
    agent.session.inheritedEventCount = 1
    // When the plugin installs with the projection still unset for this session
    install(host)
    await settle()
    // Then the session records its own Team mode selection after the inherited prefix
    const selections = agent.session.snapshotEvents().filter(event => event.type === 'team/mode')
    expect(selections).toHaveLength(2)
    expect(selections.at(-1)?.data).toEqual({ enabled: true })
    expect(host.team.enabled.has(agent.id)).toBe(true)
  })
})
