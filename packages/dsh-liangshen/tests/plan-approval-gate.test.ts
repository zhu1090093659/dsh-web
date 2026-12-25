import { describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { defineTool, ToolsService } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import * as nativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'

import * as guardPlugin from '../presets/liangshen/dispatch-guard.mjs'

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

function makeProbeTool(name: string, ran: string[], onRun?: () => string) {
  return defineTool({
    name,
    description: `Probe ${name} implementation.`,
    parameters: {},
    output: TEXT_OUTPUT,
    execute: async () => {
      ran.push(name)
      return onRun === undefined ? `${name}:ran` : onRun()
    },
  })
}

async function setupHarness(
  origin: 'user' | 'subagent',
  initialPresetState: Record<string, unknown>,
  guardConfig: Record<string, unknown> = {},
) {
  const root = new Context()
  await root.plugin(StubSessionProjections)
  await root.plugin(SystemPrompt).await()
  await root.plugin(ToolsService).await()
  await root.plugin(nativeToolRegistry).await()

  // Host root planMode (seen via agent.ctx) holds logged active only; the preset
  // isolated planMode holds pending intents set by preset /plan and exit_plan_mode.
  let hostState: Record<string, unknown> = { active: initialPresetState.active === true }
  let presetState: Record<string, unknown> = { ...initialPresetState }
  root.provide('planMode' as never, { get: () => hostState } as never)

  const presetKey = {}
  const presetScope = createScope(root, presetKey)
  const planningCtx = presetScope.ctx.isolate('planMode')
  const presetPlanFiber = planningCtx.plugin({
    name: 'stub-preset-plan-mode',
    apply(c: Context) {
      c.provide('planMode' as never, { get: () => presetState } as never)
    },
  })
  await presetPlanFiber.await()
  root.provide('agentPresets' as never, {
    serviceFor: (_agent: unknown, name: string) => (name === 'planMode' ? planningCtx.get('planMode') : undefined),
  } as never)

  const ran: string[] = []
  for (const toolName of [
    'read', 'grep', 'write', 'edit', 'apply_patch', 'bash', 'subagent',
    'enter_worktree', 'terminal_open', 'agents_delegate',
  ]) {
    root.tools.register(makeProbeTool(toolName, ran))
  }
  root.tools.register(makeProbeTool('ask_user_question', ran))
  root.tools.register(makeProbeTool('exit_plan_mode', ran, () => {
    presetState = { active: true, pending: false }
    return 'approved'
  }))

  let runningChildren: { id: string, status: string }[] = []
  root.provide('subagents' as never, {
    list: () => runningChildren,
  } as never)

  const guardFiber = presetScope.ctx.plugin({
    name: guardPlugin.name,
    inject: guardPlugin.inject,
    apply: guardPlugin.apply,
  }, guardConfig)
  await guardFiber.await()

  const agent = {
    id: origin === 'user' ? 'agent-root' : 'agent-child',
    ctx: root,
    session: { id: 's-1', header: { id: 's-1', origin } },
  }
  const agentScope = createScope(presetScope.ctx, agent, { parent: presetKey })
  agent.ctx = agentScope.ctx

  const catalogNames = () => root.tools.getAll(agent as never).map(entry => entry.name).sort()
  const stepNames = () => ToolStep.capture(root.tools, agent as never).declarations.map(entry => entry.name).sort()

  let seq = 0
  async function runBatch(toolNames: readonly string[], argsByName: Record<string, string> = {}) {
    const signal = new AbortController().signal
    const batch = await root.tools.execute({
      calls: toolNames.map((name) => {
        seq += 1
        return { type: 'tool-call' as const, id: `call-${seq}` as never, name, arguments: argsByName[name] ?? '{}' }
      }),
      signal,
      agent: agent as never,
    })
    return batch.results.map(entry => entry.result)
  }

  return {
    ran,
    runBatch,
    catalogNames,
    stepNames,
    setRunningChildren: (next: { id: string, status: string }[]) => { runningChildren = next },
    hostPlanActiveSeenByAgentCtx: () => agent.ctx.get('planMode' as never)?.get(agent as never)?.active,
    setHostPlanState: (next: Record<string, unknown>) => { hostState = { ...next } },
    setPresetPlanState: (next: Record<string, unknown>) => { presetState = { ...next } },
    disposeGuard: async () => { await guardFiber.dispose() },
    dispose: async () => {
      await guardFiber.dispose()
      await presetPlanFiber.dispose()
      await agentScope.dispose()
      await presetScope.dispose()
      await root.fiber.dispose()
    },
  }
}

describe('plan approval gate on the real tool pipeline', () => {
  it('operator blocks real write, shell, worktree, terminal and delegation execution until exit approval without changing the catalog', async () => {
    // Given a real preset scope and isolated planMode realm with Host planMode also on agent.ctx,
    // When model calls write, bash, subagent, worktree, terminal and read tools in batches, Then
    // only read tools run before exit approval, exit unlocks via preset pending false, and the
    // tool catalog and step declarations never change at any stage.
    const harness = await setupHarness('user', { active: true, pending: true })
    try {
      const baselineCatalog = harness.catalogNames()
      const baselineStep = harness.stepNames()
      expect(baselineCatalog).toContain('write')
      expect(harness.hostPlanActiveSeenByAgentCtx()).toBe(true)

      const blocked = await harness.runBatch(['write', 'bash', 'subagent', 'enter_worktree', 'terminal_open'])
      for (const result of blocked) {
        expect(result.isError).toBe(true)
        expect(result.error?.message).toContain('PLAN_APPROVAL_REQUIRED')
      }
      expect(harness.ran).toEqual([])

      const readOnly = await harness.runBatch(['read', 'grep', 'ask_user_question'])
      for (const result of readOnly) {
        expect(result.isError).toBe(false)
      }
      expect(harness.ran).toEqual(['read', 'grep', 'ask_user_question'])
      expect(harness.catalogNames()).toEqual(baselineCatalog)
      expect(harness.stepNames()).toEqual(baselineStep)

      // exit_plan_mode approval updates the preset isolated controller to pending:false
      // while Host root planMode on agent.ctx still reports logged active:true.
      const review = await harness.runBatch(['exit_plan_mode'])
      expect(review[0]?.isError).toBe(false)
      expect(review[0]?.content?.[0]).toMatchObject({ type: 'text', text: 'approved' })
      expect(harness.hostPlanActiveSeenByAgentCtx()).toBe(true)

      // Host controller simultaneously holds a stale opposite pending:true.
      harness.setHostPlanState({ active: true, pending: true })
      const afterApproval = await harness.runBatch(['write', 'bash', 'subagent', 'enter_worktree', 'terminal_open'])
      for (const result of afterApproval) {
        expect(result.isError).toBe(false)
      }
      expect(harness.ran).toEqual(['read', 'grep', 'ask_user_question', 'exit_plan_mode', 'write', 'bash', 'subagent', 'enter_worktree', 'terminal_open'])
      expect(harness.catalogNames()).toEqual(baselineCatalog)
      expect(harness.stepNames()).toEqual(baselineStep)

      // Next step boundary commits plan/mode off on both shared projections.
      harness.setHostPlanState({ active: false })
      harness.setPresetPlanState({ active: false })
      const committed = await harness.runBatch(['write'])
      expect(committed[0]?.isError).toBe(false)

      // User re-enters plan mode: preset pending true locks immediately.
      harness.setPresetPlanState({ active: false, pending: true })
      const relocked = await harness.runBatch(['apply_patch'])
      expect(relocked[0]?.isError).toBe(true)
      expect(relocked[0]?.error?.message).toContain('PLAN_APPROVAL_REQUIRED')

      // User explicit /plan off: preset pending false unlocks immediately.
      harness.setHostPlanState({ active: true })
      harness.setPresetPlanState({ active: true, pending: false })
      const offPlan = await harness.runBatch(['apply_patch'])
      expect(offPlan[0]?.isError).toBe(false)
      expect(harness.ran.at(-1)).toBe('apply_patch')
      expect(harness.catalogNames()).toEqual(baselineCatalog)
      expect(harness.stepNames()).toEqual(baselineStep)
    } finally {
      await harness.dispose()
    }
  })

  it('operator resolves real pipeline conflicts for preset over Host opposite pending and active states', async () => {
    // Given Host and preset controllers holding conflicting states on a real ToolsService,
    // When opposite pending and pending-vs-active pairs are dispatched, Then preset
    // effective state decides whether execution bodies actually run.
    const harness = await setupHarness('user', { active: true, pending: false })
    try {
      // Preset pending:false unlocks even while Host holds active:true + pending:true.
      harness.setHostPlanState({ active: true, pending: true })
      harness.setPresetPlanState({ active: true, pending: false })
      const unlocked = await harness.runBatch(['write', 'bash', 'subagent'])
      for (const result of unlocked) {
        expect(result.isError).toBe(false)
      }
      expect(harness.ran).toEqual(['write', 'bash', 'subagent'])

      // Preset active:false (no pending) unlocks even while Host holds active:true + pending:true.
      harness.setPresetPlanState({ active: false })
      const activeFalseUnlock = await harness.runBatch(['edit'])
      expect(activeFalseUnlock[0]?.isError).toBe(false)
      expect(harness.ran).toEqual(['write', 'bash', 'subagent', 'edit'])

      // Preset pending:true locks even while Host holds pending:false.
      harness.setHostPlanState({ active: true, pending: false })
      harness.setPresetPlanState({ active: false, pending: true })
      const locked = await harness.runBatch(['write', 'bash', 'subagent'])
      for (const result of locked) {
        expect(result.isError).toBe(true)
        expect(result.error?.message).toContain('PLAN_APPROVAL_REQUIRED')
      }
      expect(harness.ran).toEqual(['write', 'bash', 'subagent', 'edit'])
    } finally {
      await harness.dispose()
    }
  })

  it('operator keeps plan gate behavior unchanged when planApprovalEnabled is explicitly true', async () => {
    // Given planApprovalEnabled true on a real preset scope in active plan mode,
    // When write, bash and subagent dispatch, Then all are refused with no body run.
    const harness = await setupHarness('user', { active: true, pending: true }, { planApprovalEnabled: true })
    try {
      const results = await harness.runBatch(['write', 'bash', 'subagent'])
      for (const result of results) {
        expect(result.isError).toBe(true)
        expect(result.error?.message).toContain('PLAN_APPROVAL_REQUIRED')
      }
      expect(harness.ran).toEqual([])
    } finally {
      await harness.dispose()
    }
  })

  it('operator runs write, bash and subagent in plan mode when planApprovalEnabled is false without changing catalog', async () => {
    // Given planApprovalEnabled false and active plan mode on a real tool pipeline,
    // When write, bash and subagent run, Then bodies execute while catalog and step
    // declarations stay identical.
    const harness = await setupHarness('user', { active: true, pending: true }, { planApprovalEnabled: false })
    try {
      const baselineCatalog = harness.catalogNames()
      const baselineStep = harness.stepNames()

      const results = await harness.runBatch(['write', 'bash', 'subagent'])
      for (const result of results) {
        expect(result.isError).toBe(false)
      }
      expect(harness.ran).toEqual(['write', 'bash', 'subagent'])
      expect(harness.catalogNames()).toEqual(baselineCatalog)
      expect(harness.stepNames()).toEqual(baselineStep)
    } finally {
      await harness.dispose()
    }
  })

  it('operator keeps DELEGATED_CALLER and ACTIVE_CHILD_SLEEP_FORBIDDEN on real pipeline in plan mode when planApprovalEnabled is false', async () => {
    // Given planApprovalEnabled false and plan mode active on real pipelines, When
    // a delegated child calls coordinator and execution tools and a root parent
    // sleeps with a running child, Then only the plan gate is relaxed.
    const childHarness = await setupHarness('subagent', { active: true, pending: true }, { planApprovalEnabled: false })
    try {
      const results = await childHarness.runBatch(['ask_user_question', 'exit_plan_mode', 'write', 'bash', 'subagent'])
      expect(results[0]?.isError).toBe(true)
      expect(results[0]?.error?.message).toContain('DELEGATED_CALLER')
      expect(results[1]?.isError).toBe(true)
      expect(results[1]?.error?.message).toContain('DELEGATED_CALLER')
      for (const result of results.slice(2)) {
        expect(result.isError).toBe(false)
      }
      expect(childHarness.ran).toEqual(['write', 'bash', 'subagent'])
    } finally {
      await childHarness.dispose()
    }

    const rootHarness = await setupHarness('user', { active: true }, { planApprovalEnabled: false })
    try {
      rootHarness.setRunningChildren([{ id: 'kid-1', status: 'running' }])
      const sleepResults = await rootHarness.runBatch(['bash'], { bash: JSON.stringify({ command: 'sleep 20' }) })
      expect(sleepResults[0]?.isError).toBe(true)
      expect(sleepResults[0]?.error?.message).toContain('ACTIVE_CHILD_SLEEP_FORBIDDEN')
      expect(rootHarness.ran).toEqual([])

      rootHarness.setRunningChildren([])
      const awakeResults = await rootHarness.runBatch(['bash'], { bash: JSON.stringify({ command: 'sleep 20' }) })
      expect(awakeResults[0]?.isError).toBe(false)
      expect(rootHarness.ran).toEqual(['bash'])
    } finally {
      await rootHarness.dispose()
    }
  })

  it('operator preserves DELEGATED_CALLER on real pipeline outside plan mode and disposes guard fiber cleanly', async () => {
    // Given a delegated child agent on a real preset scope with plan mode inactive, When it
    // calls ask_user_question, write and bash, Then coordinator tool is refused while execution
    // tools run, and disposing the guard fiber removes all guard denials.
    const harness = await setupHarness('subagent', { active: false })
    try {
      const results = await harness.runBatch(['ask_user_question', 'write', 'bash'])
      expect(results[0]?.isError).toBe(true)
      expect(results[0]?.error?.message).toContain('DELEGATED_CALLER')
      expect(results[1]?.isError).toBe(false)
      expect(results[2]?.isError).toBe(false)
      expect(harness.ran).toEqual(['write', 'bash'])

      await harness.disposeGuard()
      harness.setPresetPlanState({ active: true })
      const afterDispose = await harness.runBatch(['write'])
      expect(afterDispose[0]?.isError).toBe(false)
      expect(harness.ran).toEqual(['write', 'bash', 'write'])
    } finally {
      await harness.dispose()
    }
  })
})
