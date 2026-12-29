import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'
import { afterEach, describe, expect, it } from 'vitest'
import { HostTaskLedger } from '../src/host-ledger.ts'
import { TaskBoardHostService } from '../src/host-service.ts'
import { PowerInhibitor } from '../src/power-inhibitor.ts'
import type { ModelCatalogView } from '../src/core/model-catalog.ts'
import { fixtureWorkspaces } from './workspace-fixture.ts'

const NOW = 1_700_000_000_000

const roots: string[] = []

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-task-board-effort-service-'))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const catalog: ModelCatalogView = {
  default: { provider: 'deepseek', model: 'deepseek-chat' },
  groups: [{
    id: 'deepseek',
    models: [
      { id: 'deepseek-chat' },
      { id: 'deepseek-reasoner', reasoning: { efforts: [{ id: 'high' }, { id: 'low' }], defaultEffort: 'low' } },
    ],
  }],
}

interface Harness {
  service: TaskBoardHostService
  selectModel: Array<Record<string, unknown>>
  prompt: Array<Record<string, unknown>>
  settle: () => Promise<void>
}

function harness(options: { catalog?: ModelCatalogView; rejectSelectModel?: boolean | (() => boolean); sessionEffort?: string } = {}): Harness {
  const selectModel: Array<Record<string, unknown>> = []
  const prompt: Array<Record<string, unknown>> = []
  let created = 0
  const gateway = {
    stream: async () => ({ async *[Symbol.asyncIterator]() {} }),
    invoke: async (request: { namespace: string; method: string; args: Record<string, unknown> }) => {
      if (request.namespace === 'agentPresets') return { presets: [] }
      const payload = (request.args.request ?? {}) as Record<string, unknown>
      if (request.method === 'create') {
        created += 1
        return { sessionId: 'session-' + String(created) }
      }
      if (request.method === 'rename') return { title: payload.title, seq: 1 }
      if (request.method === 'selectModel') {
        selectModel.push(payload)
        const reject = typeof options.rejectSelectModel === 'function' ? options.rejectSelectModel() : options.rejectSelectModel === true
        if (reject) throw new Error('session/selectModel refused the route')
        return { selected: { provider: payload.provider, model: payload.model } }
      }
      if (request.method === 'projections') {
        return { values: { modelSelection: options.sessionEffort === undefined ? null : { lastUsed: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: options.sessionEffort }, next: null } } }
      }
      if (request.method === 'prompt') {
        prompt.push(payload)
        return { accepted: true }
      }
      throw new Error('unexpected gateway call: ' + request.method)
    },
  } as unknown as TypertGateway
  const service = new TaskBoardHostService(gateway, {
    ledger: new HostTaskLedger(scratch(), () => NOW),
    power: new PowerInhibitor({ platform: 'linux' }),
    now: () => NOW,
    ...(options.catalog === undefined ? {} : { modelCatalog: async () => options.catalog }),
    workspaceRegistry: fixtureWorkspaces(),
  })
  return {
    service,
    selectModel,
    prompt,
    settle: async () => { for (let turn = 0; turn < 50; turn += 1) await Promise.resolve() },
  }
}

function seedCard(live: Harness, id: string, input: Record<string, unknown>): void {
  live.service.apply('seed-' + id, { kind: 'create', id, input: { title: id, description: '', prompt: 'do work', ...input } })
}

describe('reasoning effort on a board-launched execution', () => {
  it('user running a card that pins a declared effort sees it reach the new session', async () => {
    // Given a board whose catalog declares the effort for the pinned model
    const live = harness({ catalog })
    seedCard(live, 'task-a', { model: 'deepseek/deepseek-reasoner', reasoningEffort: 'high' })

    // When the user runs the card
    live.service.apply('run-task-a', { kind: 'run', taskId: 'task-a' })
    await live.settle()

    // Then the execution session is composed at that model route and that effort
    expect(live.selectModel).toEqual([{ sessionId: 'session-1', provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' }])
    expect(live.service.snapshot().tasks[0]?.executions).toHaveLength(1)
  })

  it('user running a card switched to a model without that level sees no effort sent', async () => {
    // Given a card whose effort its pinned plain model does not declare
    const live = harness({ catalog })
    seedCard(live, 'task-a', { model: 'deepseek/deepseek-chat', reasoningEffort: 'high' })

    // When the user runs the card
    live.service.apply('run-task-a', { kind: 'run', taskId: 'task-a' })
    await live.settle()

    // Then the model is selected without any effort, and the run still opens
    expect(live.selectModel).toEqual([{ sessionId: 'session-1', provider: 'deepseek', model: 'deepseek-chat' }])
    expect(live.service.snapshot().tasks[0]?.executions).toHaveLength(1)
  })

  it('user running a card on a deployment without a model catalog sees the effort withheld', async () => {
    // Given a board that serves no host model catalog
    const live = harness()
    seedCard(live, 'task-a', { model: 'deepseek/deepseek-reasoner', reasoningEffort: 'high' })

    // When the user runs the card
    live.service.apply('run-task-a', { kind: 'run', taskId: 'task-a' })
    await live.settle()

    // Then nothing unverifiable is sent, while the model pin itself stands
    expect(live.selectModel).toEqual([{ sessionId: 'session-1', provider: 'deepseek', model: 'deepseek-reasoner' }])
  })

  it('user clearing a card effort and running it again leaves the model at its own default', async () => {
    // Given a card whose effort was cleared through the board
    const live = harness({ catalog })
    seedCard(live, 'task-a', { model: 'deepseek/deepseek-reasoner', reasoningEffort: 'high' })
    live.service.apply('clear-task-a', { kind: 'update', taskId: 'task-a', patch: { reasoningEffort: '' } })

    // When the user runs the card
    live.service.apply('run-task-a', { kind: 'run', taskId: 'task-a' })
    await live.settle()

    // Then the card stores nothing and the session keeps the model's own default level
    expect(live.service.snapshot().tasks[0]?.reasoningEffort).toBeUndefined()
    expect(live.selectModel).toEqual([{ sessionId: 'session-1', provider: 'deepseek', model: 'deepseek-reasoner' }])
  })

  it('user whose confirmed effort the session refuses sees the run fail with an empty prompt queue', async () => {
    // Given a card whose declared model/effort pair the gateway refuses
    const live = harness({ catalog, rejectSelectModel: true })
    seedCard(live, 'task-a', { model: 'deepseek/deepseek-reasoner', reasoningEffort: 'high' })

    // When the user runs the card
    live.service.apply('run-task-a', { kind: 'run', taskId: 'task-a' })
    await live.settle()

    // Then the attempt is recorded as a visible failure with the refusal reason,
    const execution = live.service.snapshot().tasks[0]?.executions[0]
    expect(live.selectModel).toEqual([{ sessionId: 'session-1', provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' }])
    expect(live.prompt).toEqual([])
    expect(execution?.result).toBe('failed')
    expect(execution?.error).toContain('refused the route')
  })

  it('user running a model-pinned card whose model switch is refused gets a failed execution with model-selection-failed and no prompt', async () => {
    // Given a card pinning only a model and a host that refuses selectModel
    const live = harness({ catalog, rejectSelectModel: true })
    seedCard(live, 'task-a', { model: 'deepseek/deepseek-reasoner' })

    // When the user runs the card
    live.service.apply('run-task-a', { kind: 'run', taskId: 'task-a' })
    await live.settle()

    // Then the execution settles as failed with a structured error code and zero prompts
    const task = live.service.snapshot().tasks[0]
    const execution = task?.executions[0]
    expect(live.prompt).toEqual([])
    expect(execution?.result).toBe('failed')
    expect(execution?.errorCode).toBe('model-selection-failed')
    expect(execution?.error).toContain('deepseek/deepseek-reasoner')
  })

  it('user rerunning a model-pinned card whose model switch is refused terminates the rerun without prompting', async () => {
    // Given a card that ran once and now faces a refusing selectModel
    let reject = false
    const live = harness({ catalog, rejectSelectModel: () => reject })
    seedCard(live, 'task-a', { model: 'deepseek/deepseek-reasoner', reasoningEffort: 'low' })
    live.service.apply('run-first', { kind: 'run', taskId: 'task-a' })
    await live.settle()
    live.service.apply('settle-first', { kind: 'settle', taskId: 'task-a' })
    reject = true

    // When the user reruns the card
    live.service.apply('rerun-failed', { kind: 'rerun', taskId: 'task-a' })
    await live.settle()

    // Then the rerun fails before queuing a second prompt and carries the structured code
    const task = live.service.snapshot().tasks[0]
    const rerunExecution = task?.executions[task.executions.length - 1]
    expect(live.prompt).toHaveLength(1)
    expect(rerunExecution?.result).toBe('failed')
    expect(rerunExecution?.errorCode).toBe('model-selection-failed')
  })

  it('user updating only the model keeps the stored effort and run applies the task effort over the session effort', async () => {
    // Given a card pinning low effort on a model and a session currently at high effort
    const live = harness({ catalog, sessionEffort: 'high' })
    seedCard(live, 'task-a', { model: 'deepseek/deepseek-reasoner', reasoningEffort: 'low' })

    // When only model is patched (and omitted/null model clears do not touch effort)
    live.service.apply('patch-model', { kind: 'update', taskId: 'task-a', patch: { model: 'deepseek/deepseek-reasoner' } })
    expect(live.service.snapshot().tasks[0]?.reasoningEffort).toBe('low')
    live.service.apply('run-task-a', { kind: 'run', taskId: 'task-a' })
    await live.settle()

    // Then the task override reaches selectModel rather than the session's effort
    expect(live.selectModel).toEqual([{ sessionId: 'session-1', provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'low' }])
    expect(live.prompt).toHaveLength(1)
  })

  it('user clearing a model pin with null keeps effort, and a card with no model pin runs on the host default path', async () => {
    // Given a card with both model and effort pins
    const live = harness({ catalog })
    seedCard(live, 'task-a', { model: 'deepseek/deepseek-reasoner', reasoningEffort: 'low' })

    // When the model pin is cleared via null and the card runs with effort inherited default absent
    live.service.apply('clear-model', { kind: 'update', taskId: 'task-a', patch: { model: null } })
    live.service.apply('clear-effort', { kind: 'update', taskId: 'task-a', patch: { reasoningEffort: null } })
    const cleared = live.service.snapshot().tasks[0]
    live.service.apply('run-default', { kind: 'run', taskId: 'task-a' })
    await live.settle()

    // Then neither pin remains and no selectModel call is needed on the default path
    expect(cleared?.model).toBeUndefined()
    expect(cleared?.reasoningEffort).toBeUndefined()
    expect(live.selectModel).toEqual([])
    expect(live.prompt).toHaveLength(1)
  })
})
