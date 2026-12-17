/**
 * The registry restriction is the only paging surface under a collapsed wire;
 * sync it before prompt providers render so the first request is consistent.
 */

import { describe, expect, it } from 'vitest'

import { apply, name } from '../presets/liangshen/tool-catalog.mjs'
import { apply as applyActivate } from '../presets/liangshen/tool-activate.mjs'
import {
  DEFAULT_MAX_ACTIVE_NAMESPACES,
  DEFAULT_PAGED_TOOL_PATTERNS,
  inactiveNamespaces,
  replayActivations,
  withheldToolNames,
} from '../presets/liangshen/paging.mjs'

type Listener = (first: any, second: any, third: any) => Promise<any>

const RESIDENT = [
  { name: 'bash', description: 'Run commands in a bash shell.' },
  { name: 'read', description: 'Read a UTF-8 text file.' },
]

const PAGED = [
  { name: 'mcp__github__create_issue', description: 'Create a GitHub issue.' },
  { name: 'mcp__github__list_prs', description: 'List pull requests.' },
  { name: 'mcp__codegraph__explore', description: 'Explore the code graph.' },
  { name: 'mcp__ssh__exec', description: 'Run a remote command.' },
  { name: 'mcp__docker__ps', description: 'List containers.' },
]

const FOO_TOOL = { name: 'foo_exec', description: 'Run a foo command.' }

const PLUGIN = [
  { name: 'browser_navigate', description: 'Open a page.' },
  { name: 'browser_snapshot', description: 'Read the page DOM.' },
  { name: 'task_board_list', description: 'List task board cards.' },
  { name: 'task_board_create', description: 'Create a task board card.' },
  { name: 'team_comment', description: 'Comment on a team issue.' },
  { name: 'squads_create', description: 'Create a squad.' },
  { name: 'squad_member_add', description: 'Add a squad member.' },
  { name: 'ui_present', description: 'Present a page to the client.' },
  { name: 'ssh_exec', description: 'Run a command on a host.' },
]

interface RegistryOptions {
  restrictThrows?: boolean
}

// `run_code` stays outside the registry, so schema lists cannot reveal the transport.
function registry(surface: unknown[], options: RegistryOptions = {}) {
  const layers = new Map<unknown, Array<{ allow?: Set<string>; deny?: Set<string> }>>()
  const visible = (agent: any): any[] => {
    const filters = agent?.ctx === undefined ? [] : layers.get(agent.ctx) ?? []
    return surface.filter((tool: any) => filters.every(filter => (
      !(filter.allow !== undefined && !filter.allow.has(tool.name))
      && !(filter.deny !== undefined && filter.deny.has(tool.name))
    )))
  }
  return {
    schemas: (agent?: any) => visible(agent).map(tool => ({ ...(tool as object) })),
    sdkSchemas: (agent?: any) => visible(agent),
    get: (toolName: string, agent?: any) => visible(agent).find((tool: any) => tool.name === toolName),
    scoped: (agent: any) => ({
      schemas: () => visible(agent),
      sdkSchemas: () => visible(agent),
      restrict(filter: { allow?: string[]; deny?: string[] }) {
        if (options.restrictThrows === true) throw new Error('registry refused the filter')
        if (filter.allow === undefined && filter.deny === undefined) throw new Error('tools.restrict({}) is a no-op')
        const known = new Set(surface.map((tool: any) => tool.name))
        const named = [...filter.allow ?? [], ...filter.deny ?? []]
        const unknown = named.filter(toolName => !known.has(toolName))
        if (unknown.length > 0) throw new Error(`tools.restrict() names unknown global tool "${unknown[0]}"`)
        const compiled = {
          ...filter.allow !== undefined ? { allow: new Set(filter.allow) } : {},
          ...filter.deny !== undefined ? { deny: new Set(filter.deny) } : {},
        }
        const layer = layers.get(agent.ctx) ?? []
        layer.push(compiled)
        layers.set(agent.ctx, layer)
        return () => {
          const index = layer.indexOf(compiled)
          if (index >= 0) layer.splice(index, 1)
          if (layer.length === 0) layers.delete(agent.ctx)
        }
      },
    }),
  }
}

interface Harness {
  listeners: Map<string, { listener: Listener; options: any }>
  warnings: string[]
  tools: ReturnType<typeof registry>
  emit(event: string, ...args: unknown[]): Promise<unknown>
  assemble(agent: any): Promise<any>
  wireNames(agent: any): string[]
  catalog(agent: any): Promise<string>
}

const TOOL_SET = Object.freeze({ admitted: 'step' })

interface HarnessOptions {
  restrictThrows?: boolean
  pageable?: boolean
  surface?: unknown[]
  ptcRuntime?: boolean
}

function harness(config: Record<string, unknown> = {}, options: HarnessOptions = {}): Harness {
  const surface = options.surface ?? (options.pageable === false ? RESIDENT : [...RESIDENT, ...PAGED])
  const tools = registry(surface, options)
  const listeners = new Map<string, { listener: Listener; options: any }>()
  const warnings: string[] = []
  const services: Record<string, unknown> = { tools }
  if (options.ptcRuntime !== false) services.ptcRuntime = { language: 'typescript' }
  const ctx = {
    on(event: string, callback: Listener, opts?: any) { listeners.set(event, { listener: callback, options: opts }) },
    get: (service: string) => services[service],
    logger: { warn: (message: string) => { warnings.push(message) } },
  }
  apply(ctx, config)
  const harnessed: Harness = {
    listeners,
    warnings,
    tools: tools as never,
    async emit(event: string, ...args: unknown[]) {
      return listeners.get(event)!.listener(...(args as [any, any, any]))
    },
    async assemble(agent: any) {
      return listeners.get('system-prompt/assemble')!.listener(
        { sections: [] },
        { agent, toolSet: TOOL_SET },
        async () => ({ sections: [], contexts: [], variables: {} }),
      )
    },
    wireNames(agent: any) {
      return tools.schemas(agent).map((tool: any) => tool.name)
    },
    async catalog(agent: any) {
      const decision = await listeners.get('agent/pre-step')!.listener(
        { agent, messages: [{ id: 'user', source: { kind: 'user' } }], turn: 1, step: 1, signal: {} },
        async () => ({ kind: 'enter', messages: [{ id: 'user', source: { kind: 'user' } }] }),
      )
      return decision.messages.find((message: any) => message?.source?.kind === name || message?.source?.plugin === name)?.content[0].text ?? ''
    },
  }
  services.systemPrompt = { assemble: async (context: any) => harnessed.assemble(context?.agent) }
  return harnessed
}

async function agentOf(h: Harness, events: unknown[] = []) {
  const agent: any = { session: { snapshotEvents: () => events } }
  agent.ctx = { tools: h.tools.scoped(agent) }
  await h.emit('agent/created', { agent, source: 'startup' })
  return agent
}

function call(callId: string, toolName: string, args: unknown) {
  return [
    { type: 'tool/call', data: { callId, name: toolName, arguments: JSON.stringify(args) } },
    { type: 'tool/result', data: { message: { source: { callId }, content: [{ type: 'text', text: 'ok' }] } } },
  ]
}

function activation(namespace: string, callId: string) {
  return call(callId, 'tool_activate', { namespace })
}

describe('gentle paging under the collapsed ptc wire', () => {
  it('operator gets the scope paged before its first request, so that request renders a consistent SDK section', async () => {
    // Given a harness whose wire carries resident tools and paged namespaces
    // When the scope is read before any assembly has run, and then assembled
    // When the scope is read before any assembly has run, and then assembled
    const h = harness()
    const agent = await agentOf(h)

    expect(h.tools.sdkSchemas(agent).map((tool: any) => tool.name)).toEqual(['bash', 'read'])
    expect(h.tools.get('mcp__github__create_issue', agent)).toBeUndefined()
    expect(h.tools.get('mcp__codegraph__explore', agent)).toBeUndefined()

    await h.assemble(agent)
    expect(h.tools.get('mcp__github__create_issue', agent)).toBeUndefined()
    expect(h.tools.get('bash', agent)).toBeDefined()

    const text = await h.catalog(agent)
    expect(text).not.toContain('- `mcp__github__create_issue')
    expect(text).toContain('<inactive_namespaces>')
    expect(text).toContain('Call `await tools.tool_activate({ namespace: "github" })`')
    expect(text).toContain('Call `await tools.tool_activate({ namespace: "codegraph" })`')
    expect(text).toContain('`run_code` is the only tool that can be called directly')
    expect(text).toContain('unreachable from inside a program too until they are activated')
  })

  it('operator activates a namespace through the post-call hook, onto the program surface and into the SDK projection', async () => {
    // Given a harness whose collapsed wire has already been assembled
    // When a tool_activate call lands and the next request is assembled
    // Then the namespace reaches the program surface and the SDK projection while every other namespace stays withheld
    const h = harness()
    const agent = await agentOf(h)
    await h.assemble(agent)

    // The post-execute hook sees the completed call pair and re-pages before the next assembly.
    ;(agent.session as any).snapshotEvents = () => activation('github', 'c1')
    await h.emit('tools/post-execute', { agent, name: 'tool_activate' }, {}, () => Promise.resolve({ kind: 'accept' }))
    await h.assemble(agent)

    expect(h.tools.get('mcp__github__create_issue', agent)?.name).toBe('mcp__github__create_issue')
    expect(h.tools.sdkSchemas(agent).map((tool: any) => tool.name)).toContain('mcp__github__list_prs')
    expect(h.tools.get('mcp__codegraph__explore', agent)).toBeUndefined()

    const text = await h.catalog(agent)
    expect(text).toContain('- namespace `github` (activated):')
    expect(text).toContain('  - `mcp__github__create_issue')
    expect(text).toContain('Call `await tools.tool_activate({ namespace: "codegraph" })`')
    expect(text).not.toContain('Call `await tools.tool_activate({ namespace: "github" })`')
  })

  it('operator sees the evicted namespace withheld again once a fourth activation pages it out', async () => {
    // Given four activations recorded in the durable event stream
    // When the next assembly publishes the page
    // Then the least recently used namespace is withheld again while the newer ones stay reachable
    const h = harness()
    const agent = await agentOf(h, [
      ...activation('github', 'c1'),
      ...activation('codegraph', 'c2'),
      ...activation('ssh', 'c3'),
      ...activation('docker', 'c4'),
    ])
    await h.assemble(agent)

    expect(h.tools.get('mcp__github__create_issue', agent)).toBeUndefined()
    expect(h.tools.get('mcp__ssh__exec', agent)).toBeDefined()
    expect(h.tools.get('mcp__docker__ps', agent)).toBeDefined()

    const text = await h.catalog(agent)
    expect(text).toContain('Call `await tools.tool_activate({ namespace: "github" })`')
    expect(text).not.toContain('- `mcp__github__create_issue')
  })

  it('rebuilds the same page from the durable event stream alone', async () => {
    // A fresh registration over the same events must produce the same page.
    const events = activation('github', 'c1')
    const first = harness()
    const second = harness()
    const agentA = await agentOf(first, events)
    const agentB = await agentOf(second, events)
    expect(first.tools.sdkSchemas(agentA).map((tool: any) => tool.name))
      .toEqual(second.tools.sdkSchemas(agentB).map((tool: any) => tool.name))
    expect(await first.catalog(agentA)).toBe(await second.catalog(agentB))
    expect(first.tools.sdkSchemas(agentA).map((tool: any) => tool.name)).toContain('mcp__github__create_issue')
  })

  it('keeps the page installed across assemblies, in the ptc wording', async () => {
    // Given a paged scope, When a second assembly runs, Then it re-derives the
    // Given a paged scope, When a second assembly runs, Then it re-derives the
    // Given a paged scope, When a second assembly runs, Then it re-derives the
    const h = harness()
    const agent = await agentOf(h)
    expect(h.tools.get('mcp__github__create_issue', agent)).toBeUndefined()
    await h.assemble(agent)
    await h.assemble(agent)
    expect(h.tools.get('mcp__github__create_issue', agent)).toBeUndefined()
    const text = await h.catalog(agent)
    expect(text).toContain('The page covers the whole surface here')
    expect(text).toContain('`run_code` is the only tool that can be called directly')
  })

  it('does not accumulate restrictions across syncs', async () => {
    const h = harness()
    const agent = await agentOf(h)
    const once = h.tools.sdkSchemas(agent).map((tool: any) => tool.name)
    await h.emit('agent/created', { agent, source: 'resume' })
    await h.assemble(agent)
    await h.emit('tools/post-execute', { agent, name: 'read' }, {}, () => Promise.resolve({ kind: 'accept' }))
    // Re-sync must be idempotent; reading its own output would keep shrinking the surface.
    expect(h.tools.sdkSchemas(agent).map((tool: any) => tool.name)).toEqual(once)
    expect(once).toEqual(['bash', 'read'])
  })

  it('operator gets no page refresh from a resident tool call, only from one the replay reads', async () => {
    // Given a paged scope whose durable log gained an activation AFTER the page
    // was installed, When a resident host builtin completes, Then the page stays
    // was installed, When a resident host builtin completes, Then the page stays
    const h = harness()
    const agent = await agentOf(h)
    await h.assemble(agent)
    ;(agent.session as any).snapshotEvents = () => activation('ssh', 'c2')

    await h.emit('tools/post-execute', { agent, name: 'read' }, {}, () => Promise.resolve({ kind: 'accept' }))

    expect(h.tools.get('mcp__ssh__exec', agent)).toBeUndefined()
    expect(h.tools.get('mcp__github__create_issue', agent)).toBeUndefined()
    expect(h.tools.get('bash', agent)?.name).toBe('bash')
  })

  it('operator page catches up after every call the activation replay reads', async () => {
    // Given the same paged scope and a log that gained an activation, When a call
    // Given the same paged scope and a log that gained an activation, When a call
    // call into a paged family - Then the page catches up before the next request.
    for (const toolName of ['tool_activate', 'run_code', 'mcp__ssh__exec']) {
      const h = harness()
      const agent = await agentOf(h)
      await h.assemble(agent)
      ;(agent.session as any).snapshotEvents = () => activation('ssh', 'c2')

      await h.emit('tools/post-execute', { agent, name: toolName }, {}, () => Promise.resolve({ kind: 'accept' }))

      expect(h.tools.get('mcp__ssh__exec', agent)?.name).toBe('mcp__ssh__exec')
      expect(h.tools.get('mcp__github__create_issue', agent)).toBeUndefined()
    }
  })

  it('operator gets the same page and summary from one partition as from the standalone helpers', async () => {
    // Given a surface carrying resident, MCP-bridge and plugin-family tools, When
    // Given a surface carrying resident, MCP-bridge and plugin-family tools, When
    // one sync derives the page, Then the withheld names and the paged summary
    const surface = [...RESIDENT, ...PAGED, ...PLUGIN]
    const h = harness({}, { surface })
    const events = activation('ssh', 'c1')
    const agent = await agentOf(h, events)
    await h.assemble(agent)

    const { active } = replayActivations(events, DEFAULT_MAX_ACTIVE_NAMESPACES, DEFAULT_PAGED_TOOL_PATTERNS)
    const withheld = withheldToolNames(surface, DEFAULT_PAGED_TOOL_PATTERNS, active)
    const visibleNames = surface.map((tool: any) => tool.name).filter((toolName: string) => !withheld.includes(toolName))
    expect(h.tools.schemas(agent).map((tool: any) => tool.name)).toEqual(visibleNames)

    const text = await h.catalog(agent)
    const remaining = [...inactiveNamespaces(surface, DEFAULT_PAGED_TOOL_PATTERNS, active).keys()]
    expect(remaining).toContain('github')
    for (const namespace of remaining) {
      expect(text).toContain(`Call \`await tools.tool_activate({ namespace: "${namespace}" })\``)
    }
  })

  it("pages the 'native' roster too, since the waterfall can no longer filter it", async () => {
    const h = harness({ presentation: 'native' })
    const agent = await agentOf(h)
    await h.assemble(agent)
    expect(h.wireNames(agent)).toEqual(['bash', 'read'])
    expect(h.tools.get('mcp__github__create_issue', agent)).toBeUndefined()
    const text = await h.catalog(agent)
    expect(text).toContain('<inactive_namespaces>')
    expect(text).not.toContain('run_code')
  })

  it('survives a registry that refuses the restriction, warning once and keeping every tool', async () => {
    const h = harness({}, { restrictThrows: true })
    const agent = await agentOf(h)
    await h.emit('agent/created', { agent, source: 'resume' })
    await h.assemble(agent)

    const pagingWarnings = h.warnings.filter(message => message.includes('could not restrict'))
    expect(pagingWarnings).toHaveLength(1)
    expect(h.tools.get('mcp__github__create_issue', agent)).toBeDefined()
    const text = await h.catalog(agent)
    expect(text).toContain('- `mcp__github__create_issue')
    expect(text).not.toContain('<inactive_namespaces>')
  })

  it('pages a native fallback deployment too, where no code runtime is mounted', async () => {
    const h = harness({ presentation: 'ptc' }, { ptcRuntime: false })
    const agent = await agentOf(h)

    expect(h.tools.get('mcp__github__create_issue', agent)).toBeUndefined()

    await h.assemble(agent)
    expect(h.wireNames(agent)).toEqual(['bash', 'read'])

    const text = await h.catalog(agent)
    expect(text).toContain('<inactive_namespaces>')
    expect(text).toContain('This presentation carries no program transport')
    expect(text).not.toContain('run_code')
  })

  it('pages a scope whose composition selects the native roster', async () => {
    const h = harness({ presentation: 'native' })
    const agent = await agentOf(h)

    expect(h.tools.get('mcp__github__create_issue', agent)).toBeUndefined()

    await h.assemble(agent)
    expect(h.wireNames(agent)).toEqual(['bash', 'read'])
    expect(h.warnings).toEqual([])
  })

  it('never names the reserved transport in a restriction, even with nothing paged', async () => {
    const h = harness({}, { pageable: false })
    const agent = await agentOf(h)
    await h.assemble(agent)
    expect(h.wireNames(agent)).toEqual(['bash', 'read'])
    expect(h.tools.sdkSchemas(agent).map((tool: any) => tool.name)).toEqual(['bash', 'read'])
    expect(h.warnings).toEqual([])
  })
})

describe('plugin tool families under the shipped patterns', () => {
  const PLUGIN_SURFACE = [...RESIDENT, ...PLUGIN]

  it('operator gets every shipped plugin family paged out before the first request', async () => {
    // Given a scope whose rows mount the plugin tool families
    // When the scope is created and the first request is assembled
    // Then the wire, the generated SDK and a program dispatch all carry the host
    const h = harness({}, { surface: PLUGIN_SURFACE })
    const agent = await agentOf(h)

    expect(h.tools.sdkSchemas(agent).map((tool: any) => tool.name)).toEqual(['bash', 'read'])
    await h.assemble(agent)
    expect(h.wireNames(agent)).toEqual(['bash', 'read'])
    // Program dispatch resolves through the same restriction, so paged calls are refused, not just hidden.
    expect(h.tools.get('task_board_list', agent)).toBeUndefined()
    expect(h.tools.get('ui_present', agent)).toBeUndefined()

    const text = await h.catalog(agent)
    for (const namespace of ['browser', 'squad', 'ssh', 'task_board', 'team', 'ui']) {
      expect(text).toContain(`Call \`await tools.tool_activate({ namespace: "${namespace}" })\``)
    }
    expect(text).toContain('- `squad` (2 tools, e.g. `squad_member_add`): Add a squad member. Call `await tools.tool_activate({ namespace: "squad" })`')
    expect(text).not.toContain('- `task_board_list')
  })

  it('operator activates one family and gets exactly its tools back', async () => {
    // Given a paged plugin surface whose log already carries one activation
    // When the next request is assembled
    // Then that family reaches the program surface and the SDK projection while
    const h = harness({}, { surface: PLUGIN_SURFACE })
    const agent = await agentOf(h, [...activation('task_board', 'c1')])
    await h.assemble(agent)

    expect(h.tools.get('task_board_list', agent)?.name).toBe('task_board_list')
    expect(h.tools.sdkSchemas(agent).map((tool: any) => tool.name)).toContain('task_board_create')
    expect(h.tools.get('browser_navigate', agent)).toBeUndefined()
    expect(h.tools.get('squads_create', agent)).toBeUndefined()

    const text = await h.catalog(agent)
    expect(text).toContain('- namespace `task_board` (activated):')
    expect(text).not.toContain('Call `await tools.tool_activate({ namespace: "task_board" })`')
    expect(text).toContain('Call `await tools.tool_activate({ namespace: "squad" })`')
  })

  it('operator sees the oldest plugin family paged out once a fourth is activated', async () => {
    // Given four plugin families activated in the durable log
    // When the next assembly publishes the page
    // Then the least recently used family is withheld again while the newer three stay reachable
    const h = harness({}, { surface: PLUGIN_SURFACE })
    const agent = await agentOf(h, [
      ...activation('task_board', 'c1'),
      ...activation('squad', 'c2'),
      ...activation('browser', 'c3'),
      ...activation('ssh', 'c4'),
    ])
    await h.assemble(agent)

    expect(h.tools.get('task_board_list', agent)).toBeUndefined()
    expect(h.tools.get('squads_create', agent)?.name).toBe('squads_create')
    expect(h.tools.get('browser_navigate', agent)?.name).toBe('browser_navigate')
    expect(h.tools.get('ssh_exec', agent)?.name).toBe('ssh_exec')

    const text = await h.catalog(agent)
    expect(text).toContain('Call `await tools.tool_activate({ namespace: "task_board" })`')
    expect(text).not.toContain('- `task_board_list')
  })

  it('operator keeps a family used from inside a program on the wire past the LRU cap', async () => {
    // Given three active plugin families and a use of the OLDEST through a dispatch
    // When a fourth family is activated
    // Then the used family is still reachable and the untouched one is paged out
    const h = harness({}, { surface: PLUGIN_SURFACE })
    const agent = await agentOf(h, [
      ...activation('task_board', 'c1'),
      ...activation('squad', 'c2'),
      ...activation('browser', 'c3'),
      ptcToolDispatch('task_board_list', 'call_root:ptc:1'),
      ...activation('ssh', 'c4'),
    ])
    await h.assemble(agent)

    expect(h.tools.get('task_board_list', agent)?.name).toBe('task_board_list')
    expect(h.tools.get('browser_navigate', agent)?.name).toBe('browser_navigate')
    expect(h.tools.get('ssh_exec', agent)?.name).toBe('ssh_exec')
    expect(h.tools.get('squads_create', agent)).toBeUndefined()

    const text = await h.catalog(agent)
    expect(text).toContain('Call `await tools.tool_activate({ namespace: "squad" })`')
    expect(text).not.toContain('Call `await tools.tool_activate({ namespace: "task_board" })`')
  })

  it('operator gets MCP servers and plugin families paged side by side, each under its own name', async () => {
    // Given one surface carrying both an MCP bridge and the plugin families
    // When the shipped patterns page it and one MCP namespace is activated
    // Then the MCP derivation is untouched and one activation lifts one namespace
    const h = harness({}, { surface: [...RESIDENT, ...PAGED, ...PLUGIN] })
    const agent = await agentOf(h, [...activation('github', 'c1')])
    await h.assemble(agent)

    expect(h.tools.get('mcp__github__create_issue', agent)?.name).toBe('mcp__github__create_issue')
    expect(h.tools.get('mcp__codegraph__explore', agent)).toBeUndefined()
    expect(h.tools.get('squads_create', agent)).toBeUndefined()
    expect(h.tools.get('task_board_list', agent)).toBeUndefined()

    const text = await h.catalog(agent)
    expect(text).toContain('Call `await tools.tool_activate({ namespace: "codegraph" })`')
    expect(text).toContain('Call `await tools.tool_activate({ namespace: "task_board" })`')
    expect(text).toContain('Call `await tools.tool_activate({ namespace: "squad" })`')
  })

  it('operator keeps every host builtin resident in both presentations', async () => {
    // Given a scope carrying the plugin families beside the host builtins
    // When both presentations assemble
    // Then the builtins stay on the wire and reachable, whatever the transport
    await Promise.all(['native', 'ptc'].map(async (presentation) => {
      const h = harness({ presentation }, {
        surface: [...PLUGIN_SURFACE, { name: 'web_search', description: 'Search the web.' }],
      })
      const agent = await agentOf(h)
      await h.assemble(agent)
      expect(h.wireNames(agent), presentation).toEqual(['bash', 'read', 'web_search'])
      expect(h.tools.get('read', agent)?.name, presentation).toBe('read')
      expect(h.tools.get('web_search', agent)?.name, presentation).toBe('web_search')
      expect(h.warnings, presentation).toEqual([])
    }))
  })
})

/**
 * Activation must use the catalog's pre-restriction partition; scoped schema
 * reads already omit the namespaces it must offer.
 */
function ptcToolDispatch(toolName: string, subCallId: string, isError = false) {
  return {
    type: 'tool/ptc-dispatch',
    data: {
      rootCallId: 'call_root',
      parentCallId: 'call_root',
      subCallId,
      name: toolName,
      arguments: {},
      isError,
      content: [{ type: 'text', text: isError ? 'boom' : 'ok' }],
    },
  }
}

function ptcDispatch(namespace: string, subCallId: string) {
  return {
    type: 'tool/ptc-dispatch',
    data: {
      rootCallId: 'call_root',
      parentCallId: 'call_root',
      subCallId,
      name: 'tool_activate',
      arguments: { namespace },
      isError: false,
      content: [{ type: 'text', text: 'Activated' }],
    },
  }
}

describe('tool_activate against the restricted ptc surface', () => {
  function activateToolWith(config: Record<string, unknown>): any {
    const registered: any[] = []
    applyActivate({ tools: { register: (spec: any) => registered.push(spec) }, get: () => undefined }, config)
    expect(registered).toHaveLength(1)
    return registered[0]
  }

  function activateTool(): any {
    return activateToolWith({})
  }

  it('operator gets one eviction answer from the catalog and the activation tool under custom patterns', async () => {
    // Given a catalog and an activation tool mounted on ONE custom pattern list
    // When a use of the custom-only foo family refreshes it and a fourth
    // Then the activation tool agrees github was evicted and re-activates it,
    const custom = ['mcp__*', 'foo_*']
    const h = harness({ pagedToolPatterns: custom }, { surface: [...RESIDENT, ...PAGED, ...PLUGIN, FOO_TOOL] })
    const agent = await agentOf(h, [
      ...activation('foo', 'c1'),
      ...activation('github', 'c2'),
      ...activation('codegraph', 'c3'),
      // Divergent pattern lists let activation and registry disagree about active namespaces.
      ptcToolDispatch('foo_exec', 'call_root:ptc:1'),
      ...activation('docker', 'c4'),
    ])
    await h.assemble(agent)

    expect(h.tools.get('mcp__github__list_prs', agent)).toBeUndefined()
    expect(h.tools.get('foo_exec', agent)?.name).toBe('foo_exec')

    const tool = activateToolWith({ pagedToolPatterns: custom })
    const result = await tool.execute({ namespace: 'github' }, { callId: 'call-2', agent })
    expect(result.text).toContain('Activated namespace "github" (2 tools): mcp__github__create_issue, mcp__github__list_prs')
    await expect(tool.execute({ namespace: 'foo' }, { callId: 'call-3', agent }))
      .rejects.toThrow(/already active/)
  })

  it('activates a namespace the restriction hid from the scope projection', async () => {
    const h = harness()
    const agent = await agentOf(h)
    expect(h.tools.schemas(agent).map((tool: any) => tool.name)).toEqual(['bash', 'read'])

    const result = await activateTool().execute({ namespace: 'github' }, { callId: 'call-1', agent })
    expect(result.text).toContain('Activated namespace "github" (2 tools): mcp__github__create_issue, mcp__github__list_prs')
  })

  it('lifts the page for a namespace activated from inside a program', async () => {
    const h = harness()
    const agent = await agentOf(h, [ptcDispatch('github', 'call_root:ptc:1')])

    const names = h.tools.schemas(agent).map((tool: any) => tool.name)
    expect(names).toContain('mcp__github__create_issue')
    expect(names).not.toContain('mcp__codegraph__explore')
  })

  it('still names a namespace whose tools are all already active', async () => {
    const h = harness()
    const agent = await agentOf(h, [...activation('github', 'call-a')])
    expect(h.tools.schemas(agent).map((tool: any) => tool.name)).toContain('mcp__github__create_issue')
    await expect(activateTool().execute({ namespace: 'github' }, { callId: 'call-b', agent }))
      .rejects.toThrow(/already active/)
  })
})
