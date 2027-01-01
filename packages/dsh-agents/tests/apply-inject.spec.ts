import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { apply, inject, SQUAD_CONTEXT_NAME } from '../src/index.ts'
import { MEMBER_PROMPT_SECTION_NAME } from '../src/host/member-prompt.ts'
import { DSH_AGENTS_ROUTE_PATHS } from '../src/protocol.ts'

interface FakeHostOptions {
  readonly strictPropertyReads?: boolean
}

interface FakeHost {
  readonly ctx: Context
  readonly routes: string[]
  readonly warnings: string[]
  readonly events: string[]
  emit(name: string, ...args: unknown[]): void
  readonly contexts: Array<{ name: string; text: (context: never) => string }>
  readonly sections: Array<{ name: string; text: (context: never) => string }>
  release(): void
}

function createFakeHost(services: Record<string, unknown> = {}, options: FakeHostOptions = {}): FakeHost {
  const routes: string[] = []
  const warnings: string[] = []
  const events: string[] = []
  const contexts: Array<{ name: string; text: (context: never) => string }> = []
  const sections: Array<{ name: string; text: (context: never) => string }> = []
  const disposers: Array<() => unknown> = []
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const available = new Map<string, unknown>(Object.entries(services))

  const systemPrompt = {
    section: (registration: { name: string; text: (context: never) => string }): (() => void) => {
      sections.push(registration)
      return () => undefined
    },
    context: (registration: { name: string; text: (context: never) => string }): (() => void) => {
      contexts.push(registration)
      return () => undefined
    },
    getSectionOrder: () => 0,
    getContextOrder: () => 0,
  }
  const webServer = {
    register: (route: { path: string }): (() => void) => {
      routes.push(route.path)
      return () => undefined
    },
  }
  const target: Record<string, unknown> = {
    effect: (callback: () => unknown): (() => void) => {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose as () => unknown)
      return () => undefined
    },
    on: (name: string, listener: (...args: unknown[]) => unknown) => {
      events.push(name)
      const registered = listeners.get(name) ?? []
      registered.push(listener)
      listeners.set(name, registered)
      return () => {
        const index = registered.indexOf(listener)
        if (index >= 0) registered.splice(index, 1)
      }
    },
    get: (name: string) => available.get(name),
    logger: { warn: (message: unknown) => { warnings.push(String(message)) } },
    fiber: { effect: (callback: () => unknown) => callback() },
    reflect: {
      provide: (name: string, value: unknown): (() => void) => {
        available.set(name, value)
        return () => { available.delete(name) }
      },
    },
  }
  for (const name of inject) {
    target[name] = name === 'webServer' ? webServer : name === 'systemPrompt' ? systemPrompt : undefined
  }

  let ctx: Context
  const proxy = new Proxy(target, {
    get(inner, property) {
      if (typeof property === 'symbol' || property === 'then' || property.startsWith('_')) {
        return Reflect.get(inner, property)
      }
      if (Reflect.has(inner, property)) return Reflect.get(inner, property)
      if (property === 'root') return proxy
      if (available.has(property) && options.strictPropertyReads !== true) return available.get(property)
      throw new Error(`cannot get property "${property}" without inject`)
    },
  })
  ctx = proxy as unknown as Context
  target.root = proxy

  return {
    ctx,
    routes,
    warnings,
    events,
    emit: (name, ...args) => {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
    },
    contexts,
    sections,
    release: () => {
      for (const dispose of disposers.splice(0)) {
        try {
          void Promise.resolve(dispose()).catch(() => undefined)
        } catch {
        }
      }
    },
  }
}

let home: string
let previousHome: string | undefined

beforeEach(() => {
  previousHome = process.env.DSH_HOME
  home = mkdtempSync(join(tmpdir(), 'dsh-agents-inject-'))
  process.env.DSH_HOME = home
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

describe('row mount under an inject-enforcing context', () => {
  it('operator mounts the ledger routes and subscribes to agent/created with no Team service served', () => {
    // Given a deployment that serves no agentTeams service, When the row applies, Then the sixteen ledger routes mount, nothing fails, and the row is listening for the agents whose Team mode it may switch on.
    const host = createFakeHost({}, { strictPropertyReads: true })
    try {
      expect(() => { apply(host.ctx, { enabled: true }) }).not.toThrow()
      expect(host.routes).toEqual([...DSH_AGENTS_ROUTE_PATHS])
      expect(host.events).toContain('agent/created')
      expect(host.events).toContain('llm/models-updated')
      expect(host.events).toContain('llm/adapters-updated')
      expect(host.warnings.filter(message => message.includes('Team'))).toEqual([])
    } finally {
      host.release()
    }
  })

  it('operator row subscribes to permanent session deletion signals and never to cold release summaries', () => {
    // Given an inject-enforcing host that serves only the required mount services
    const host = createFakeHost({}, { strictPropertyReads: true })
    try {
      // When the dsh-agents row applies
      apply(host.ctx, { enabled: true })
      // Then mirror deletion cleanup listens to both deletion signals and never api-session/added
      expect(host.events.filter(name => name === 'workspace/session-deleted')).toEqual(['workspace/session-deleted'])
      expect(host.events.filter(name => name === 'api-session/removed')).toEqual(['api-session/removed'])
      expect(host.events).not.toContain('api-session/added')
    } finally {
      host.release()
    }
  })

  it('operator registers no session projection of its own', () => {
    // Given a deployment that serves the projection registry, When the row applies, Then it registers no projection at all: agentTeam and subagentCatalog both belong to the Host's runtime, and a second registration of one key is the failure this row must never cause.
    const projections: Array<{ key: string; stateVersion: number }> = []
    const host = createFakeHost({
      sessionProjections: {
        register: (definition: { key: string; stateVersion: number }) => {
          projections.push({ key: definition.key, stateVersion: definition.stateVersion })
          return { stateOf: () => ({}) }
        },
      },
    }, { strictPropertyReads: true })
    try {
      apply(host.ctx, { enabled: true })
      expect(projections).toEqual([])
    } finally {
      host.release()
    }
  })
})

function fakeAgent(id: string, parentSession?: string): unknown {
  return { id, session: { header: { parentSession } } }
}

function announceAgent(root: Context, agent: unknown): void {
  (root as unknown as { emit(name: string, payload: unknown): void }).emit('agent/created', { agent, source: 'startup' })
}

describe('Lead report scope', () => {
  it('operator keeps unrelated subagents out of report monitoring until the Lead enables Team mode', () => {
    // Given a deployment serving live agents and Team mode, When dsh-agents applies, Then it filters subagent reports by the root Lead's Team mode before monitoring them.
    let tracked = false
    const agents = new Map<string, unknown>([
      ['lead-session', fakeAgent('lead-session')],
      ['child-session', fakeAgent('child-session', 'lead-session')],
    ])
    const reworks: Array<{ targetId: string; text: string }> = []
    const host = createFakeHost({
      agents: { get: (id: string) => agents.get(id) },
      agentTeams: { isEnabled: (agent: { id: string }) => tracked && agent.id === 'lead-session', setEnabled: async () => undefined },
      subagents: {
        sendMessage: async (_sender: unknown, targetId: string, content: Array<{ type: string; text?: string }>) => {
          reworks.push({ targetId, text: content.map(block => block.text ?? '').join('') })
          return 'msg-1'
        },
        startActivation: async () => ({ name: 'agent-1' }),
        getProvider: () => undefined,
        resolveMaxDepth: () => 1,
        rootOf: (agent: unknown) => agent,
      },
    }, { strictPropertyReads: true })
    const startInfo = { runId: 'run-1', parentSessionId: 'lead-session', id: 'child-session', provider: 'spawn', local: true }
    const endInfo = {
      ...startInfo,
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: 'Done without report sections.' }],
    }
    try {
      apply(host.ctx, { enabled: true })
      host.emit('subagent/start', startInfo)
      host.emit('subagent/end', endInfo)
      expect(reworks).toEqual([])

      tracked = true
      host.emit('subagent/start', { ...startInfo, runId: 'run-2' })
      host.emit('subagent/end', { ...endInfo, runId: 'run-2' })
      expect(reworks.map(item => item.targetId)).toEqual(['child-session'])
      expect(reworks[0]?.text).toContain('What I ran')
    } finally {
      host.release()
    }
  })
})

describe('native Team mode for a squad Lead', () => {
  it('operator enables Team mode on the run record and leaves every other session alone', async () => {
    // Given a real cordis Host that serves the Team service and the live agent registry, When a squad run is launched and its record is written, Then setEnabled(lead, true) is called for that Lead without waiting for any announce, an ordinary session and a teammate never reach it, and a later announce of an already-enabled Lead is a no-op.
    const root = new Context()
    const routes: WebRoute[] = []
    const enabled: string[] = []
    const calls: Array<{ method: string; enabled: number }> = []
    let leadEnabled = false

    root.plugin({
      name: 'fake-host-services',
      apply(provider: Context) {
        provider.provide('systemPrompt', {
          section: () => () => undefined,
          context: () => () => undefined,
          getSectionOrder: () => 0,
          getContextOrder: () => 0,
        })
        provider.provide('typertGateway', {
          invoke: async (request: { namespace: string; method: string }): Promise<unknown> => {
            calls.push({ method: request.method, enabled: enabled.length })
            return request.namespace === 'session' && request.method === 'create' ? { sessionId: 'lead-session' } : {}
          },
        })
        provider.provide('agents', {
          get: (sessionId: string) => sessionId === 'lead-session' ? fakeAgent('lead-session') : undefined,
        })
        provider.provide('agentTeams', {
          isEnabled: () => leadEnabled,
          setEnabled: async (agent: { id: string }) => {
            enabled.push(agent.id)
            leadEnabled = true
          },
        })
        provider.provide('webServer', {
          register: (route: WebRoute): (() => void) => {
            routes.push(route)
            return () => undefined
          },
        })
      },
    })

    let failure: unknown
    root.plugin({
      name: 'dsh-agents-row',
      inject: [...inject],
      apply(row: Context) {
        try {
          apply(row, { enabled: true })
        } catch (error) {
          failure = error
        }
      },
    })

    await vi.waitFor(() => {
      expect(routes.map(route => route.path)).toEqual([...DSH_AGENTS_ROUTE_PATHS])
    })
    expect(failure).toBeUndefined()

    const server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://local').pathname
      const route = routes.find(candidate => candidate.path === path)
      if (route === undefined) {
        res.writeHead(404)
        res.end()
        return
      }
      void Promise.resolve(route.handler(req, res)).catch(() => {
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('the test server did not bind')
    const base = 'http://127.0.0.1:' + String(address.port)
    const post = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
      const response = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
        body: JSON.stringify(body),
      })
      expect(response.status).toBe(200)
      return await response.json() as Record<string, unknown>
    }

    try {
      announceAgent(root, fakeAgent('lead-session'))
      expect(enabled).toEqual([])

      const created = await post('/dsh-agents/api/team', { team: { name: 'Squad' } })
      const teamId = (created.team as { id: string }).id
      const run = await post('/dsh-agents/api/squad/run', { teamId, firstMessage: 'go' })
      expect(run.run).toMatchObject({ sessionId: 'lead-session', kind: 'squad', status: 'running' })

      await vi.waitFor(() => { expect(enabled).toEqual(['lead-session']) })
      expect(calls.map(call => call.method)).toContain('prompt')
      expect(calls.find(call => call.method === 'prompt')?.enabled).toBe(1)

      announceAgent(root, fakeAgent('ordinary-session'))
      announceAgent(root, fakeAgent('teammate-session', 'lead-session'))
      announceAgent(root, fakeAgent('lead-session'))
      expect(enabled).toEqual(['lead-session'])
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => { server.close(error => { if (error) reject(error); else resolve() }) })
    }
  })
})

describe('Team roster on an enabled root', () => {
  it('operator with Team mode on gets the squad roster only for a root, and no text when Team mode is off', () => {
    // Given one squad in the ledger and a root plus its child, When Team mode toggles on, Then only the root sees the roster, the child sees none, and turning Team mode off withdraws it again.
    const dir = join(home, 'dsh-agents')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ledger.json'), JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      teams: [{
        id: 'team-1',
        name: 'Research',
        createdAt: 1,
        updatedAt: 1,
        members: [{ id: 'member-1', teamId: 'team-1', name: 'Scout', preset: 'xundong', brief: 'Reads the diff', createdAt: 1, updatedAt: 1 }],
      }],
      runs: [],
    }))
    let enabled = false
    const agents = new Map<string, unknown>([
      ['team-session', fakeAgent('team-session')],
      ['child-session', fakeAgent('child-session', 'team-session')],
    ])
    const host = createFakeHost({
      agents: { get: (id: string) => agents.get(id) },
      agentTeams: { isEnabled: () => enabled, setEnabled: async () => undefined },
    }, { strictPropertyReads: true })
    try {
      apply(host.ctx, { enabled: true })
      const context = host.contexts.find(candidate => candidate.name === SQUAD_CONTEXT_NAME)
      expect(context?.name).toBe(SQUAD_CONTEXT_NAME)
      const render = (id: string): string => context!.text({ agent: { id } } as never)
      expect(render('team-session')).toBe('')
      enabled = true
      const roster = render('team-session')
      expect(roster).toContain('Agent Teams is enabled in this session')
      expect(roster).toContain('Research')
      expect(roster).toContain('target "Research / Scout"')
      expect(roster).toContain('Reads the diff')
      expect(render('child-session')).toBe('')
      enabled = false
      expect(render('team-session')).toBe('')
    } finally {
      host.release()
    }
  })
})

describe('member brief for a delegated teammate', () => {
  it('operator delegating through the mounted row gets the member brief on the reserved teammate session', async () => {
    // Given a squad stored in the ledger and a Host row with a live spawn provider, When agents_delegate starts a member, Then the member-brief section renders that brief for the reserved child session and nothing for others.
    const dir = join(home, 'dsh-agents')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ledger.json'), JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      teams: [{
        id: 'team-1',
        name: 'Research',
        createdAt: 1,
        updatedAt: 1,
        members: [{ id: 'member-1', teamId: 'team-1', name: 'Scout', brief: 'Only backend work.', createdAt: 1, updatedAt: 1 }],
      }],
      runs: [],
    }))
    const registered = new Map<string, ToolDefinition>()
    const activations: Array<{ childId?: string; prompt?: unknown }> = []
    const tools = {
      register(tool: ToolDefinition) {
        registered.set(tool.name, tool)
        return () => { registered.delete(tool.name) }
      },
      get: (name: string) => registered.get(name),
    }
    const subagents = {
      startActivation: async (spec: { childId?: string; prompt?: unknown }) => {
        activations.push(spec)
        return { name: 'agent-1', ...(spec.childId === undefined ? {} : { childId: spec.childId }) }
      },
      getProvider: (name: string) => name === 'spawn'
        ? { name: 'spawn', capabilities: { agentOptions: true, agentPreset: true, depthLimit: true }, continuable: true, inheritsParentContext: false }
        : undefined,
      resolveMaxDepth: () => 1,
      rootOf: (agent: unknown) => agent,
    }
    const host = createFakeHost({ tools, subagents }, { strictPropertyReads: true })
    try {
      apply(host.ctx, { enabled: true })
      const delegate = registered.get('agents_delegate')
      expect(delegate?.name).toBe('agents_delegate')
      const value = await delegate!.execute(
        { target: 'Research / Scout', prompt: 'Implement the sync endpoint' },
        { agent: { id: 'parent-session' }, callId: 'call-1', signal: new AbortController().signal } as never,
      )
      expect(value).toEqual({ kind: 'activation', name: 'agent-1' })
      expect(activations[0]).toMatchObject({
        childId: expect.any(String),
        prompt: [{ type: 'text', text: 'Only backend work.\n\nImplement the sync endpoint' }],
      })
      const section = host.sections.find(candidate => candidate.name === MEMBER_PROMPT_SECTION_NAME)
      expect(section?.name).toBe(MEMBER_PROMPT_SECTION_NAME)
      const childId = String(activations[0]?.childId)
      expect(section!.text({ agent: { id: childId } } as never)).toBe('Only backend work.')
      expect(section!.text({ agent: { id: 'ordinary-session' } } as never)).toBe('')
    } finally {
      host.release()
    }
  })
})

describe('a workspace registry that activates after the row applied', () => {
  it('operator offers the registry to the picker and to a pinned run once it activates', async () => {
    // Given a real cordis Host that serves no workspaceRegistry when the row applies, When a sibling fiber provides one and the panel then reads state and runs a member pinned to ws-1, Then the state view carries the offered workspaces and createSession is handed the pinned workspace id.
    const root = new Context()
    const routes: WebRoute[] = []
    const calls: Array<{ namespace: string; method: string; args: Record<string, unknown> }> = []

    root.plugin({
      name: 'fake-host-services',
      apply(provider: Context) {
        provider.provide('systemPrompt', {
          section: () => () => undefined,
          context: () => () => undefined,
          getSectionOrder: () => 0,
          getContextOrder: () => 0,
        })
        provider.provide('typertGateway', {
          invoke: async (request: { namespace: string; method: string; args: Record<string, unknown> }): Promise<unknown> => {
            calls.push({ namespace: request.namespace, method: request.method, args: request.args })
            return request.namespace === 'session' && request.method === 'create' ? { sessionId: 'session-1' } : {}
          },
        })
        provider.provide('webServer', {
          register: (route: WebRoute): (() => void) => {
            routes.push(route)
            return () => undefined
          },
        })
      },
    })

    let failure: unknown
    root.plugin({
      name: 'dsh-agents-row',
      inject: [...inject],
      apply(row: Context) {
        try {
          apply(row, { enabled: true })
        } catch (error) {
          failure = error
        }
      },
    })

    await vi.waitFor(() => {
      expect(routes.map(route => route.path)).toEqual([...DSH_AGENTS_ROUTE_PATHS])
    })
    expect(failure).toBeUndefined()

    const server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://local').pathname
      const route = routes.find(candidate => candidate.path === path)
      if (route === undefined) {
        res.writeHead(404)
        res.end()
        return
      }
      void Promise.resolve(route.handler(req, res)).catch(() => {
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('the test server did not bind')
    const base = 'http://127.0.0.1:' + String(address.port)
    const get = async (path: string): Promise<Record<string, unknown>> => {
      const response = await fetch(base + path, { headers: { 'sec-fetch-site': 'same-origin' } })
      expect(response.status).toBe(200)
      return await response.json() as Record<string, unknown>
    }
    const post = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
      const response = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
        body: JSON.stringify(body),
      })
      expect(response.status).toBe(200)
      return await response.json() as Record<string, unknown>
    }

    try {
      expect('workspaces' in await get('/dsh-agents/api/state')).toBe(false)

      root.plugin({
        name: 'late-workspace-registry',
        apply(provider: Context) {
          provider.provide('workspaceRegistry', { list: () => [{ id: 'ws-1', title: 'repo' }] })
        },
      })
      await vi.waitFor(() => {
        const registry = root.get('workspaceRegistry') as { list: () => unknown } | undefined
        expect(registry?.list()).toEqual([{ id: 'ws-1', title: 'repo' }])
      })

      expect((await get('/dsh-agents/api/state')).workspaces).toEqual([{ id: 'ws-1', title: 'repo' }])

      const created = await post('/dsh-agents/api/team', { team: { name: 'Squad', workspaceId: 'ws-1' } })
      const team = created.team as { id: string }
      const added = await post('/dsh-agents/api/member', { teamId: team.id, member: { name: 'M' } })
      const memberId = (added.team as { members: Array<{ id: string }> }).members[0].id
      const run = await post('/dsh-agents/api/run', { teamId: team.id, memberId })

      expect(run.run).toMatchObject({ sessionId: 'session-1', status: 'running' })
      expect(calls).toContainEqual({ namespace: 'session', method: 'create', args: { request: { workspaceId: 'ws-1' } } })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => { server.close(error => { if (error) reject(error); else resolve() }) })
    }
  })
})
