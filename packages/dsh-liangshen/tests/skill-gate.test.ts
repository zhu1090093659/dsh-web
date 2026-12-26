import { describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { defineTool, ToolsService } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import * as nativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'

import * as gatePlugin from '../presets/liangshen/skill-gate.mjs'
import * as catalogPlugin from '../presets/liangshen/tool-catalog.mjs'
import * as activatePlugin from '../presets/liangshen/tool-activate.mjs'

interface SkillItem {
  name: string
  provider: string
  invocation: { modelInvocable: boolean }
}

class StubSessionProjections extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sessionProjections', true)
  }
  register(): () => void {
    return () => {}
  }
}

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
}

interface HarnessOptions {
  skills: SkillItem[]
  gateConfig?: Record<string, unknown>
  withPaging?: boolean
  pagedPatterns?: string[]
}

async function setupHarness(options: HarnessOptions) {
  const root = new Context()
  await root.plugin(StubSessionProjections)
  await root.plugin(SystemPrompt).await()
  await root.plugin(ToolsService).await()
  await root.plugin(nativeToolRegistry).await()

  const skillsState = { list: [...options.skills] }
  root.provide('skills' as never, {
    snapshot: async () => ({ skills: skillsState.list, complete: true }),
  } as never)
  const liveAgents: unknown[] = []
  root.provide('agents' as never, { list: () => liveAgents } as never)

  const presetKey = {}
  const presetScope = createScope(root, presetKey)
  const ran: string[] = []
  root.tools.register(defineTool({
    name: 'skill',
    description: 'Load a skill by name.',
    parameters: { name: { type: 'string', required: true } },
    output: TEXT_OUTPUT,
    execute: async (args) => {
      ran.push(args.name)
      return `loaded:${args.name}`
    },
  }))
  root.tools.register(defineTool({
    name: 'read',
    description: 'Read a file.',
    parameters: {},
    output: TEXT_OUTPUT,
    execute: async () => {
      ran.push('read')
      return 'read-ok'
    },
  }))
  root.tools.register(defineTool({
    name: 'mcp__demo__ping',
    description: 'Ping demo MCP server.',
    parameters: {},
    output: TEXT_OUTPUT,
    execute: async () => {
      ran.push('mcp__demo__ping')
      return 'pong'
    },
  }))

  const pagedPatterns = options.pagedPatterns ?? ['mcp__*']
  let pagingFibers: Array<{ dispose(): Promise<void> }> = []
  if (options.withPaging !== false) {
    const pagingCfg = { pagedToolPatterns: pagedPatterns, idleReclaimSteps: 0, presentation: 'native' }
    const catalogFiber = presetScope.ctx.plugin({
      name: catalogPlugin.name,
      inject: catalogPlugin.inject,
      apply: catalogPlugin.apply,
    }, pagingCfg)
    await catalogFiber.await()
    const activateFiber = presetScope.ctx.plugin({
      name: activatePlugin.name,
      inject: activatePlugin.inject,
      apply: activatePlugin.apply,
    }, pagingCfg)
    await activateFiber.await()
    pagingFibers = [catalogFiber, activateFiber]
  }

  const gateFiber = presetScope.ctx.plugin({
    name: gatePlugin.name,
    inject: gatePlugin.inject,
    apply: gatePlugin.apply,
  }, options.gateConfig ?? {})
  await gateFiber.await()

  const agent = {
    id: 'agent-skill-gate',
    session: {
      id: 's-gate-1',
      header: { id: 's-gate-1', cwd: '/tmp' },
      events: [] as Array<{ type: string; data: Record<string, unknown> }>,
      seq: 0,
      surface: { nodes: [] as number[] },
    },
    ctx: presetScope.ctx,
  }
  const agentScope = createScope(presetScope.ctx, agent as never, { parent: presetKey })
  agent.ctx = agentScope.ctx
  liveAgents.push(agent)
  await root.serial('agent/created' as never, { agent } as never)

  const catalogNames = () => root.tools.getAll(agent as never).map(entry => entry.name).sort()
  const stepNames = (step?: ToolStep) => (step ?? ToolStep.capture(root.tools, agent as never)).declarations.map(entry => entry.name).sort()
  const wireToolNames = async (step?: ToolStep) => {
    const captured = step ?? ToolStep.capture(root.tools, agent as never)
    const assembly = await root.systemPrompt.assemble({ scope: agent as never, agent: agent as never, toolStep: captured } as never)
    return (assembly as unknown as { tools: Array<{ name: string }> }).tools.map(entry => entry.name).sort()
  }
  let callSeq = 0
  const callTool = async (name: string, args: Record<string, unknown>, toolStep?: ToolStep) => {
    callSeq += 1
    const batch = await root.tools.execute({
      calls: [{ type: 'tool-call' as const, id: `call-${callSeq}` as never, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      agent: agent as never,
      ...(toolStep === undefined ? {} : { toolStep }),
    })
    return batch.results[0].result as { isError?: boolean; error?: { message?: string } } | undefined
  }
  const setSkills = async (next: SkillItem[]) => {
    skillsState.list = [...next]
    await root.serial('skills/change' as never)
  }
  const activateNamespace = async (namespace: string) => {
    callSeq += 1
    const result = await callTool('tool_activate', { namespace })
    if (result?.isError !== true) {
      agent.session.events.push({
        type: 'tool/call',
        data: { name: 'tool_activate', callId: `call-${callSeq}`, arguments: JSON.stringify({ namespace }) },
      })
    }
    await root.systemPrompt.assemble({ scope: agent as never, agent: agent as never } as never)
    return result
  }

  return {
    captureStep: () => ToolStep.capture(root.tools, agent as never),
    catalogNames,
    stepNames,
    wireToolNames,
    callTool,
    setSkills,
    activateNamespace,
    ran,
    disposeGate: () => gateFiber.dispose(),
    dispose: async () => {
      await agentScope.dispose()
      for (const fiber of [...pagingFibers].reverse()) await fiber.dispose()
      await gateFiber.dispose()
      await presetScope.dispose()
      await root.fiber.dispose()
    },
  }
}

const enabledAlpha = (): SkillItem[] => [{ name: 'alpha', provider: 'filesystem', invocation: { modelInvocable: true } }]

describe('liangshen skill gate on the real tool pipeline', () => {
  it('user clearing every skill removes skill from ToolStep and wire catalog and blocks stale-step execution while read tools work', async () => {
    // Given a session with skill enabled and native tool presentation,
    // When the user clears every skill and later re-enables one,
    // Then ToolStep and assembly.tools drop and restore skill while stale-step calls never run disabled skills.
    const h = await setupHarness({ skills: enabledAlpha() })
    try {
      expect(h.catalogNames()).toContain('skill')
      expect(await h.wireToolNames()).toContain('skill')
      const beforeClear = await h.callTool('skill', { name: 'alpha' })
      expect(beforeClear?.isError).toBe(false)
      expect(h.ran).toEqual(['alpha'])
      const staleStep = h.captureStep()

      await h.setSkills([])
      expect(h.catalogNames()).not.toContain('skill')
      expect(h.stepNames()).toEqual(h.catalogNames())
      expect(await h.wireToolNames()).not.toContain('skill')
      expect(h.catalogNames()).toContain('read')

      const directAfterClear = await h.callTool('skill', { name: 'alpha' })
      expect(directAfterClear?.isError).toBe(true)
      const staleAfterClear = await h.callTool('skill', { name: 'alpha' }, staleStep)
      expect(staleAfterClear?.isError).toBe(true)
      expect(h.ran).toEqual(['alpha'])
      const readResult = await h.callTool('read', {})
      expect(readResult?.isError).toBe(false)

      await h.setSkills(enabledAlpha())
      expect(h.catalogNames()).toContain('skill')
      expect(await h.wireToolNames()).toContain('skill')
      const afterRestore = await h.callTool('skill', { name: 'alpha' })
      expect(afterRestore?.isError).toBe(false)
      expect(h.ran).toContain('alpha')
    } finally {
      await h.dispose()
    }
  })

  it('user partially enabled skills keep skill in catalog but refuse model-disabled names at guard level', async () => {
    // Given alpha model-invocable and beta model-invocable=false,
    // When skill tool executes alpha then beta on a step that declares skill,
    // Then alpha runs and beta is refused before its body runs while the catalog stays unchanged.
    const h = await setupHarness({
      skills: [
        ...enabledAlpha(),
        { name: 'beta', provider: 'filesystem', invocation: { modelInvocable: false } },
      ],
    })
    try {
      const baseline = h.catalogNames()
      expect(baseline).toContain('skill')
      const step = h.captureStep()
      const ok = await h.callTool('skill', { name: 'alpha' }, step)
      expect(ok?.isError).toBe(false)
      const refused = await h.callTool('skill', { name: 'beta' }, step)
      expect(refused?.isError).toBe(true)
      expect(refused?.error?.message).toContain('SKILL_NOT_IN_WHITELIST')
      expect(h.ran).toEqual(['alpha'])
      expect(h.catalogNames()).toEqual(baseline)
    } finally {
      await h.dispose()
    }
  })

  it('operator defaultSkillSelection none removes skill from catalog even when registry skills are enabled', async () => {
    // Given row config defaultSkillSelection set to none and an enabled skill in the registry,
    // When the first turn captures its tool catalog,
    // Then skill is absent from ToolStep and assembly.tools and calls are refused.
    const h = await setupHarness({
      skills: enabledAlpha(),
      gateConfig: { defaultSkillSelection: 'none' },
    })
    try {
      expect(h.catalogNames()).not.toContain('skill')
      expect(await h.wireToolNames()).not.toContain('skill')
      const refused = await h.callTool('skill', { name: 'alpha' })
      expect(refused?.isError).toBe(true)
      expect(h.ran).toEqual([])
    } finally {
      await h.dispose()
    }
  })

  it('user tool_activate expands active namespaces without evicting them and cannot reactivate a gated skill', async () => {
    // Given skill paged under namespace s and mcp paged under mcp with LRU capacity 3,
    // When activating mcp then s, clearing skills while both stay active, and re-running assembly,
    // Then previously active namespaces are not evicted by gate or activation churn and skill stays unreachable until re-enabled.
    const h = await setupHarness({
      skills: enabledAlpha(),
      pagedPatterns: ['mcp__*', 's*'],
    })
    try {
      expect(h.catalogNames()).not.toContain('mcp__demo__ping')
      expect(h.catalogNames()).not.toContain('skill')

      const mcpAct = await h.activateNamespace('demo')
      expect(mcpAct?.isError).toBe(false)
      expect(h.catalogNames()).toContain('mcp__demo__ping')
      const sAct = await h.activateNamespace('s')
      expect(sAct?.isError).toBe(false)
      expect(h.catalogNames()).toContain('skill')
      expect(h.catalogNames()).toContain('mcp__demo__ping')

      await h.setSkills([])
      await h.wireToolNames()
      expect(h.catalogNames()).not.toContain('skill')
      expect(h.catalogNames()).toContain('mcp__demo__ping')
      const refused = await h.callTool('skill', { name: 'alpha' })
      expect(refused?.isError).toBe(true)
      expect(h.ran).toEqual([])

      await h.setSkills(enabledAlpha())
      expect(h.catalogNames()).toContain('skill')
      expect(h.catalogNames()).toContain('mcp__demo__ping')

      await h.setSkills([])
      await h.disposeGate()
      expect(h.catalogNames()).toContain('skill')
    } finally {
      await h.dispose()
    }
  })

  it('operator pure skill gate policy intersects explicit whitelists with enabled skills', () => {
    // Given enabled alpha and model-disabled beta,
    // When pure policy helpers run for default auto, default none, and explicit arrays,
    // Then skillsChosenOff and resolveTurnSkillAllow return exact deterministic results.
    const skills = [
      ...enabledAlpha(),
      { name: 'beta', provider: 'filesystem', invocation: { modelInvocable: false } },
    ]
    expect(gatePlugin.skillsChosenOff([], 'auto')).toBe(true)
    expect(gatePlugin.skillsChosenOff(undefined, 'none')).toBe(true)
    expect(gatePlugin.skillsChosenOff(null, 'none')).toBe(true)
    expect(gatePlugin.skillsChosenOff(undefined, 'auto')).toBe(false)
    expect(gatePlugin.resolveTurnSkillAllow({ skills, selection: undefined, defaultSelection: 'auto' })).toEqual({
      allowedNames: ['alpha'],
      removeSkillTool: false,
    })
    expect(gatePlugin.resolveTurnSkillAllow({ skills, selection: ['beta'], defaultSelection: 'auto' })).toEqual({
      allowedNames: [],
      removeSkillTool: true,
    })
    expect(gatePlugin.resolveTurnSkillAllow({ skills, selection: [], defaultSelection: 'auto' })).toEqual({
      allowedNames: [],
      removeSkillTool: true,
    })
  })
})
