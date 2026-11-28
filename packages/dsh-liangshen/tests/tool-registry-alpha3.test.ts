import { describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolsService, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import * as nativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import * as ptcToolRegistry from '@deepseek-ai/dsh-tool-registry-ptc'
import { renderToolsSdk } from '@deepseek-ai/dsh-tool-registry-ptc'

import * as toolCatalog from '../presets/liangshen/tool-catalog.mjs'
import {
  catalogEntries,
  parseToolsSdkSurface,
} from '../presets/liangshen/tool-catalog.mjs'
import * as toolActivate from '../presets/liangshen/tool-activate.mjs'

/** Minimal Cordis service satisfying SystemPrompt's `sessionProjections` dependency. */
class StubSessionProjections extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sessionProjections', true)
  }

  register(): () => void {
    return () => {}
  }
}

/** Minimal TypeScript PTC runtime satisfying PtcToolRegistry's `ptcRuntime` dependency. */
class StubPtcRuntime extends Service {
  readonly language = 'typescript' as const
  readonly programFormat = 'function-body' as const
  readonly retainsState = false
  readonly sandboxMode = 'host' as const

  constructor(ctx: Context) {
    super(ctx, 'ptcRuntime', true)
  }

  async run(): Promise<{ output: string; images: [] }> {
    return { output: '', images: [] }
  }

  async release(): Promise<void> {}
}

/** Build one minimal valid 0.2.3-alpha.3 ToolDefinition for integration tests. */
function makeTool(
  name: string,
  description: string,
  parameters: ToolDefinition['parameters'] = {
    type: 'object',
    properties: { input: { type: 'string' } },
    required: ['input'],
    additionalProperties: false,
  },
): ToolDefinition {
  return {
    name,
    description,
    parameters,
    output: {
      schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: String((value as { text: string }).text) }],
    },
    isConcurrencySafe: () => true,
    execute: async () => ({ text: 'ok' }),
  }
}

interface TestEvent {
  type: string
  data?: Record<string, unknown>
}

interface TestAgent {
  readonly id: string
  ctx: Context
  readonly session: {
    readonly id: string
    readonly events: readonly TestEvent[]
    push(event: TestEvent): void
  }
}

/** Create a fake Agent carrying a real Cordis scope under `parentCtx`. */
function makeAgent(
  id: string,
  parentCtx: Context,
  parentKey?: object,
): { agent: TestAgent; dispose: () => Promise<void> } {
  const events: TestEvent[] = []
  const agent: TestAgent = {
    id,
    ctx: parentCtx,
    session: {
      id: `session-${id}`,
      get events() { return events },
      push(event: TestEvent) { events.push(event) },
    },
  }
  const scope = createScope(parentCtx, agent, parentKey === undefined ? undefined : { parent: parentKey })
  agent.ctx = scope.ctx
  return { agent, dispose: scope.dispose }
}

/** Run `agent/pre-step` and return any catalog message text appended for the turn. */
async function readCatalogFromPreStep(ctx: Context, agent: TestAgent): Promise<string | undefined> {
  const decision = await (ctx as any).waterfall(
    scopeTarget(ctx.tools, agent),
    'agent/pre-step',
    { agent },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const messages = Array.isArray(decision?.messages) ? decision.messages : []
  const catalog = messages.find((msg: any) => msg?.source?.kind === 'liangshen-tool-catalog')
  return catalog?.content?.[0]?.text
}

describe('parseToolsSdkSurface against real renderToolsSdk output (DSH 0.2.3-alpha.3)', () => {
  it('user recovers tool names, descriptions, and typed signatures from renderToolsSdk()', () => {
    // Given real ToolSdkSchema definitions covering scalars, enums, arrays, empty args, and exotic names
    const sdk = renderToolsSdk([
      {
        name: 'bash',
        description: 'Run shell command /* with comment */ safely',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string' },
            timeoutMs: { type: 'number' },
            mode: { type: 'string', enum: ['fast', 'safe'] },
            tags: { type: 'array', items: { type: 'string' } },
          },
          required: ['command'],
          additionalProperties: false,
        },
        output: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      },
      {
        name: 'list_agents',
        description: 'List active subagents',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
        output: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      },
      {
        name: 'mcp__demo__get-item',
        description: 'Fetch one item from demo MCP server',
        parameters: {
          type: 'object',
          properties: {
            'item-id': { type: 'string' },
            verbose: { type: 'boolean' },
          },
          required: ['item-id'],
          additionalProperties: false,
        },
        output: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      },
    ], 'function-body')

    // When the rendered tools:sdk text is parsed back into catalog schemas
    const parsed = parseToolsSdkSurface(sdk)

    // Then every binding, description, and argument signature is faithfully restored
    expect(parsed?.map((entry: any) => entry.name)).toEqual(['bash', 'list_agents', 'mcp__demo__get-item'])
    expect(parsed?.[0]?.description).toBe('Run shell command /* with comment */ safely')

    const entries = catalogEntries(parsed, 200, { patterns: ['mcp__*'] })
    const byName = new Map(entries.map((entry: any) => [entry.name, entry]))
    expect(byName.get('bash')?.signature).toBe('({ command: string, timeoutMs?: number, mode?: "fast" | "safe", tags?: string[] })')
    expect(byName.get('list_agents')?.signature).toBe('(Record<string, JsonValue>)')
    expect(byName.get('mcp__demo__get-item')).toMatchObject({
      namespace: 'demo',
      signature: '({ item-id: string, verbose?: boolean })',
      description: 'Fetch one item from demo MCP server',
    })
  })
})

describe('real 0.2.3-alpha.3 ToolsService integration', () => {
  it('user running under NativeToolRegistry pages plugin tools and activates them via tool_activate', async () => {
    // Given a real Cordis host mounting SystemPrompt, ToolsService, and NativeToolRegistry
    const root = new Context()
    await root.plugin(StubSessionProjections)
    await root.plugin(SystemPrompt)
    await root.plugin(ToolsService)
    await root.plugin(nativeToolRegistry)

    try {
      // And global host builtins plus a paged SSH tool family
      root.tools.register(makeTool('read', 'Read one file'))
      root.tools.register(makeTool('ssh_exec', 'Execute command over SSH'))
      root.tools.register(makeTool('ssh_list', 'List configured SSH hosts'))

      // And a preset scope mounting tool-catalog (native) and tool-activate
      const presetKey = { preset: 'liangshen-native' }
      const presetScope = createScope(root, presetKey)
      await presetScope.ctx.plugin(toolCatalog as any, { presentation: 'native' })
      await presetScope.ctx.plugin(toolActivate as any, {})

      const { agent, dispose } = makeAgent('native-1', presetScope.ctx, presetKey)
      try {
        // When the agent starts and assembles its first step
        await (root as any).serial('agent/created', { agent })
        const step1 = ToolStep.capture(agent.ctx.get('tools')!, agent as any)
        const assembled1 = await root.systemPrompt.assemble({
          scope: agent,
          agent,
          toolStep: step1,
        } as any)
        const catalog1 = await readCatalogFromPreStep(root, agent)

        // Then ssh_* tools are withheld from the step declarations and listed as inactive in the catalog
        expect(step1.declarations.map(d => d.name).sort()).toEqual(['read', 'tool_activate'])
        expect(assembled1.tools.map(t => t.name).sort()).toEqual(['read', 'tool_activate'])
        expect(catalog1).toContain('- `read({ input: string })`:')
        expect(catalog1).not.toContain('`ssh_exec(')
        expect(catalog1).toContain('<inactive_namespaces>')
        expect(catalog1).toContain('`ssh` (2 tools')

        // When the model activates the ssh namespace and post-execute refreshes paging
        const activateTool = agent.ctx.get('tools')!.get('tool_activate', agent)
        expect(activateTool?.name).toBe('tool_activate')
        const activationResult = await activateTool!.execute({ namespace: 'ssh' }, { agent, callId: 'call-1' } as any)
        expect((activationResult as { text: string }).text).toContain('Activated namespace "ssh" (2 tools): ssh_exec, ssh_list.')
        agent.session.push({ type: 'tool/call', data: { name: 'tool_activate', callId: 'call-1', arguments: { namespace: 'ssh' } } })
        await (root as any).waterfall(
          scopeTarget(root.tools, agent),
          'tools/post-execute',
          { name: 'tool_activate', agent },
          { isError: false, content: [] },
          async () => ({ kind: 'accept' }),
        )

        // Then the next step declares ssh_exec and ssh_list and the catalog moves ssh to activated
        const step2 = ToolStep.capture(agent.ctx.get('tools')!, agent as any)
        await root.systemPrompt.assemble({
          scope: agent,
          agent,
          toolStep: step2,
        } as any)
        const catalog2 = await readCatalogFromPreStep(root, agent)
        expect(step2.declarations.map(d => d.name).sort()).toEqual(['read', 'ssh_exec', 'ssh_list', 'tool_activate'])
        expect(catalog2).toContain('namespace `ssh` (activated)')
        expect(catalog2).not.toContain('<inactive_namespaces>')
      } finally {
        await dispose()
        await presetScope.dispose()
      }
    } finally {
      await root.fiber.dispose()
    }
  })

  it('user running under PtcToolRegistry pages global tools before renderSdk() and reconstructs the catalog from tools:sdk', async () => {
    // Given a real Cordis host with a Native root, a mock TypeScript ptcRuntime, and global + paged tools
    const root = new Context()
    await root.plugin(StubSessionProjections)
    await root.plugin(SystemPrompt)
    await root.plugin(ToolsService)
    await root.plugin(nativeToolRegistry)
    await root.plugin(StubPtcRuntime)

    try {
      root.tools.register(makeTool('read', 'Read one file'))
      root.tools.register(makeTool('task_board_list', 'List cards on the task board'))
      root.tools.register(makeTool('task_board_create', 'Create a card on the task board'))

      // And a preset scope selecting PtcToolRegistry (run_code) alongside tool-catalog (ptc) and tool-activate
      const presetKey = { preset: 'liangshen-ptc' }
      const presetScope = createScope(root, presetKey)
      await presetScope.ctx.plugin(ptcToolRegistry, {})
      await presetScope.ctx.plugin(toolCatalog as any, { presentation: 'ptc' })
      await presetScope.ctx.plugin(toolActivate as any, {})

      const { agent, dispose } = makeAgent('ptc-1', presetScope.ctx, presetKey)
      try {
        // When the agent starts, captures its PTC step, and assembles the system prompt
        await (root as any).serial('agent/created', { agent })
        const step1 = ToolStep.capture(agent.ctx.get('tools')!, agent as any)
        const assembled1 = await root.systemPrompt.assemble({
          scope: agent,
          agent,
          toolStep: step1,
        } as any)
        const catalog1 = await readCatalogFromPreStep(root, agent)

        // Then the scoped root exposes only run_code, while tools:sdk carries the non-paged bindings
        expect(step1.declarations.map(d => d.name)).toEqual(['run_code'])
        const sdkSection1 = assembled1.sections.find(section => section.name === 'tools:sdk')
        expect(sdkSection1?.text).toContain('read:')
        expect(sdkSection1?.text).toContain('tool_activate:')
        expect(sdkSection1?.text).not.toContain('task_board_list:')
        expect(sdkSection1?.text).not.toContain('task_board_create:')

        // And the catalog reconstructed from tools:sdk lists resident tools, the PTC contract, and paged task_board
        expect(catalog1).toContain('- `read({ input: string })`:')
        expect(catalog1).toContain('- `tool_activate({ namespace: string })`:')
        expect(catalog1).not.toContain('`task_board_list(')
        expect(catalog1).toContain('<inactive_namespaces>')
        expect(catalog1).toContain('`task_board` (2 tools')
        expect(catalog1).toContain('`run_code` is the only tool that can be called directly')

        // When tool_activate runs inside the PTC session and post-execute refreshes paging
        agent.session.push({ type: 'tool/ptc-dispatch', data: { name: 'tool_activate', callId: 'call-ptc-1', arguments: { namespace: 'task_board' }, isError: false } })
        await (root as any).waterfall(
          scopeTarget(root.tools, agent),
          'tools/post-execute',
          { name: 'tool_activate', agent },
          { isError: false, content: [] },
          async () => ({ kind: 'accept' }),
        )

        // Then the next PTC step's tools:sdk and catalog both expose task_board_list and task_board_create
        const step2 = ToolStep.capture(agent.ctx.get('tools')!, agent as any)
        const assembled2 = await root.systemPrompt.assemble({
          scope: agent,
          agent,
          toolStep: step2,
        } as any)
        const catalog2 = await readCatalogFromPreStep(root, agent)
        const sdkSection2 = assembled2.sections.find(section => section.name === 'tools:sdk')
        expect(sdkSection2?.text).toContain('task_board_list:')
        expect(sdkSection2?.text).toContain('task_board_create:')
        expect(catalog2).toContain('namespace `task_board` (activated)')
        expect(catalog2).toContain('task_board_list({ input: string })')
        expect(catalog2).not.toContain('<inactive_namespaces>')
      } finally {
        await dispose()
        await presetScope.dispose()
      }
    } finally {
      await root.fiber.dispose()
    }
  })
})
