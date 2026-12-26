// The tool surface must not expose permission confirmation; only the UI may approve elevated bindings.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildTaskBoardTools, TASK_BOARD_TOOL_NAMES } from '../src/host/agent-tools.ts'
import { Config, apply, resolveToolRegistry } from '../src/index.ts'
import { HostTaskLedger } from '../src/host-ledger.ts'
import { TaskBoardHostService } from '../src/host-service.ts'
import { PowerInhibitor } from '../src/power-inhibitor.ts'
import { fixtureWorkspaces } from './workspace-fixture.ts'
import { TASK_PERMISSIONS, type TaskPermission } from '../src/core/tasks.ts'

const roots: string[] = []
const NOW = 1_700_000_000_000

// The real Host service resolves its ledger from DSH_HOME, so this suite must isolate and restore it.
let previousHome: string | undefined
let scratchHome: string | undefined

beforeEach(() => {
  previousHome = process.env.DSH_HOME
  scratchHome = mkdtempSync(join(tmpdir(), 'dsh-task-board-tools-home-'))
  process.env.DSH_HOME = scratchHome
})

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  if (scratchHome !== undefined) rmSync(scratchHome, { recursive: true, force: true })
  scratchHome = undefined
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
})

function gateway(onCreate?: (sessionId: string) => Promise<{ sessionId: string }>): TypertGateway {
  let created = 0
  return {
    invoke: async (request: { namespace: string; method: string }) => {
      if (request.namespace === 'agentPresets') return { presets: [{ id: 'liangshen' }] }
      if (request.method === 'list') return { items: [] }
      if (request.method === 'create') {
        created += 1
        const sessionId = 'session-' + String(created)
        return onCreate === undefined ? { sessionId } : await onCreate(sessionId)
      }
      if (request.method === 'rename') return { title: 'renamed', seq: 1 }
      if (request.method === 'prompt') return { accepted: true }
      throw new Error('unexpected gateway call: ' + request.method)
    },
    stream: async () => ({ async *[Symbol.asyncIterator]() {} }),
  } as unknown as TypertGateway
}

interface Harness {
  host: TaskBoardHostService
  tools: ToolDefinition[]
}

function harness(options: {
  sessionDefaultPermission?: TaskPermission
  maxSubtaskDepth?: number
  createSession?: (sessionId: string) => Promise<{ sessionId: string }>
} = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'dsh-task-board-tools-'))
  roots.push(root)
  const ledger = new HostTaskLedger(root, () => NOW, {
    ...(options.maxSubtaskDepth === undefined ? {} : { maxSubtaskDepth: options.maxSubtaskDepth }),
    ...(options.sessionDefaultPermission === undefined ? {} : { sessionDefaultPermission: options.sessionDefaultPermission }),
  })
  const host = new TaskBoardHostService(gateway(options.createSession), {
    ledger,
    power: new PowerInhibitor({ platform: 'linux' }),
    now: () => NOW,
    workspaceRegistry: fixtureWorkspaces(),
  })
  harnesses.push(host)
  return { host, tools: buildTaskBoardTools(host) }
}

const harnesses: TaskBoardHostService[] = []
const activations: Array<{ dispose: () => void }> = []

afterEach(() => {
  for (const host of harnesses.splice(0)) host.dispose()
  for (const activation of activations.splice(0)) activation.dispose()
})

async function call(
  live: Harness,
  name: string,
  args: Record<string, unknown> = {},
  exec: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const tool = live.tools.find(candidate => candidate.name === name)
  if (tool === undefined) throw new Error('unknown tool ' + name)
  return await tool.execute(args, exec as never) as Record<string, unknown>
}

async function onlyTaskId(live: Harness): Promise<string> {
  const list = await call(live, 'task_board_list')
  const tasks = list.tasks as Array<{ id: string }>
  const id = tasks[0]?.id
  if (id === undefined) throw new Error('board holds no task')
  return id
}

function schemaKeys(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) return []
  if (Array.isArray(value)) return value.flatMap(schemaKeys)
  return Object.entries(value).flatMap(([key, nested]) => [key, ...schemaKeys(nested)])
}


describe('agent tool definitions', () => {
  it('operator builds every declared tool with a unique name', () => {
    // Given a live board service
    const live = harness()

    // When the tool surface is built
    const names = live.tools.map(tool => tool.name)

    // Then every declared name exists exactly once, with a description and a renderer
    expect(names).toEqual([...TASK_BOARD_TOOL_NAMES])
    expect(new Set(names).size).toBe(names.length)
    expect(live.tools.every(tool => tool.description.length > 0)).toBe(true)
    expect(live.tools.every(tool => typeof tool.output.render === 'function')).toBe(true)
  })

  it('operator finds no tool that could lift the permission confirmation gate', () => {
    // Given the declared tool names and the manage tool's action choices
    const live = harness()
    const manage = live.tools.find(tool => tool.name === 'task_board_manage')

    // When the surface is inspected for a confirmation capability
    const names = TASK_BOARD_TOOL_NAMES.join(',')
    const actions = JSON.stringify(manage?.parameters ?? {})

    // Then neither the surface nor the lifecycle action enum carries one
    expect(names).not.toContain('confirm')
    expect(actions).not.toContain('confirm')
    expect(actions).toContain('settle')
  })

  it('operator can clear a permission without an enum, const, or oneOf in the update schema', () => {
    // Given a live board service
    const live = harness()
    const update = live.tools.find(tool => tool.name === 'task_board_update')
    const create = live.tools.find(tool => tool.name === 'task_board_create')
    const updatePermission = (update!.parameters as { properties?: Record<string, unknown> }).properties?.permission
    const createPermission = (create!.parameters as { properties?: Record<string, unknown> }).properties?.permission

    // When the update tool's permission parameter is read
    const keys = schemaKeys(updatePermission)

    // Then it is a plain string schema, while create keeps its legal-value enum
    expect(updatePermission).toMatchObject({ type: 'string' })
    expect(keys).not.toContain('enum')
    expect(keys).not.toContain('const')
    expect(keys).not.toContain('oneOf')
    expect(createPermission).toMatchObject({ type: 'string', enum: [...TASK_PERMISSIONS] })
  })
})

describe('tool argument validation', () => {
  it('operator sending a call without its required id is rejected before the ledger runs', async () => {
    // Given an empty board and the get tool
    const live = harness()

    // When the model calls it without the required taskId
    // Then the typed schema rejects the call
    await expect(call(live, 'task_board_get', {})).rejects.toThrow()
    expect((await call(live, 'task_board_list')).total).toBe(0)
  })

  it('operator asking manage for a confirmation action is rejected by the schema', async () => {
    // Given a card and the lifecycle tool
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const taskId = await onlyTaskId(live)

    // When the model tries to confirm a permission binding through it
    // Then the action enum has no such member and the call is rejected
    await expect(call(live, 'task_board_manage', { taskId, action: 'confirm-permission' })).rejects.toThrow()
  })
})

describe('task_board_list and task_board_get', () => {
  it('user lists board cards with their column, lineage and board summary', async () => {
    // Given a board with a root task and one subtask
    const live = harness()
    await call(live, 'task_board_create', { title: 'root', prompt: 'do root' })
    const rootId = await onlyTaskId(live)
    await call(live, 'task_board_create', { title: 'child', parentId: rootId, prompt: 'do child' })

    // When the user lists every card
    const list = await call(live, 'task_board_list')
    const tasks = list.tasks as Array<{ title: string; parentId?: string; subtaskCount?: number }>
    const board = list.board as { maxSubtaskDepth: number; sessionDefaultPermission: string; counts: Record<string, number> }

    // Then the lineage and the deployment constants are reported
    expect(tasks.map(task => task.title)).toEqual(['root', 'child'])
    expect(tasks[0]?.subtaskCount).toBe(1)
    expect(tasks[1]?.parentId).toBe(rootId)
    expect(board.maxSubtaskDepth).toBe(1)
    expect(board.sessionDefaultPermission).toBe('read-only')
    expect(board.counts.todo).toBe(2)
  })

  it('user reads one card in full and gets a refusal for an unknown id', async () => {
    // Given a board holding one task with a prompt
    const live = harness()
    await call(live, 'task_board_create', { title: 'root', prompt: 'do root' })
    const rootId = await onlyTaskId(live)

    // When the user reads that card and then an unknown id
    // When the user reads that card and then an unknown id
    const detail = await call(live, 'task_board_get', { taskId: rootId })
    const missing = await call(live, 'task_board_get', { taskId: 'no-such-task' })

    expect((detail.task as { prompt: string }).prompt).toBe('do root')
    expect(missing.ok).toBe(false)
    expect(missing.code).toBe('task-not-found')
  })

  it('operator narrows list rows with include switches and fields while limit still counts every match', async () => {
    // Given a root card with a long body and a run, plus one subtask
    const live = harness()
    await call(live, 'task_board_create', { title: 'root', description: 'long body', prompt: 'do root' })
    const rootId = await onlyTaskId(live)
    await call(live, 'task_board_create', { title: 'child', description: 'child body', parentId: rootId })
    await call(live, 'task_board_run', { taskId: rootId })

    // When the operator reads the default row, then switches the verbose sections off
    const full = await call(live, 'task_board_list', { query: 'root' })
    const fullRow = (full.tasks as Array<Record<string, unknown>>)[0]
    const compact = await call(live, 'task_board_list', {
      query: 'root',
      includeDescription: false,
      includeLatestExecution: false,
    })
    const compactRow = (compact.tasks as Array<Record<string, unknown>>)[0]

    // Then the default stays compatible and only the requested sections disappear
    expect(fullRow).toMatchObject({ description: 'long body' })
    expect(fullRow?.latestExecution).toMatchObject({ sessionId: 'session-1' })
    expect(compactRow).not.toHaveProperty('description')
    expect(compactRow).not.toHaveProperty('latestExecution')
    expect(compactRow?.executionCount).toBe(1)
    expect(compactRow?.title).toBe('root')

    // When the operator asks for an explicit field allowlist with a row limit
    const projected = await call(live, 'task_board_list', { limit: 1, fields: ['id', 'title', 'status', 'updatedAt'] })
    const suppressed = await call(live, 'task_board_list', { query: 'root', fields: ['id', 'description'], includeDescription: false })
    const unknown = await call(live, 'task_board_list', { fields: ['id', 'notAField'] })
    const empty = await call(live, 'task_board_list', { fields: [] })

    // Then only requested fields come back, include switches still win, and limit semantics are unchanged
    expect(projected.total).toBe(2)
    expect(projected.count).toBe(1)
    expect((projected.tasks as Array<Record<string, unknown>>)).toHaveLength(1)
    expect(Object.keys((projected.tasks as Array<Record<string, unknown>>)[0] as object).sort()).toEqual(['id', 'status', 'title', 'updatedAt'])
    expect(suppressed.tasks).toEqual([{ id: rootId }])
    expect(unknown).toMatchObject({ ok: false, code: 'invalid-fields' })
    expect(String(unknown.message)).toContain('notAField')
    expect(empty).toMatchObject({ ok: false, code: 'invalid-fields' })
  })

  it('operator narrows card detail with include switches and an explicit fields allowlist', async () => {
    // Given a root with a description, prompt, subtask, and one execution
    const live = harness()
    await call(live, 'task_board_create', { title: 'root', description: 'long body', prompt: 'do root' })
    const rootId = await onlyTaskId(live)
    await call(live, 'task_board_create', { title: 'child', description: 'child body', prompt: 'do child', parentId: rootId })
    await call(live, 'task_board_run', { taskId: rootId })

    // When the operator reads the default detail, then omits each large section
    const full = await call(live, 'task_board_get', { taskId: rootId })
    const compact = await call(live, 'task_board_get', {
      taskId: rootId,
      includePrompt: false,
      includeDescription: false,
      includeSubtasks: false,
      includeExecutions: false,
      includeLatestExecution: false,
    })
    const fullTask = full.task as Record<string, unknown>
    const compactTask = compact.task as Record<string, unknown>

    // Then the default stays full while the compact form keeps only the card identity and metadata
    expect(fullTask).toMatchObject({ prompt: 'do root', description: 'long body' })
    expect(fullTask.subtasks).toHaveLength(1)
    expect(fullTask.executions).toHaveLength(1)
    for (const omitted of ['prompt', 'description', 'subtasks', 'executions', 'latestExecution']) {
      expect(compactTask).not.toHaveProperty(omitted)
    }
    expect(compactTask.title).toBe('root')

    // When the operator uses a fields allowlist alongside include switches
    const projected = await call(live, 'task_board_get', { taskId: rootId, fields: ['id', 'title', 'prompt'] })
    const suppressed = await call(live, 'task_board_get', { taskId: rootId, fields: ['id', 'title', 'prompt'], includePrompt: false })
    const noDescription = await call(live, 'task_board_get', { taskId: rootId, includeDescription: false })
    const noLatest = await call(live, 'task_board_get', { taskId: rootId, includeLatestExecution: false })
    const unknown = await call(live, 'task_board_get', { taskId: rootId, fields: ['id', 'notAField'] })

    // Then requested fields are projected, include switches still suppress sections, and unknown names are refused
    expect(Object.keys(projected.task as object).sort()).toEqual(['id', 'prompt', 'title'])
    expect(Object.keys(suppressed.task as object).sort()).toEqual(['id', 'title'])
    expect(noDescription.task).not.toHaveProperty('description')
    expect((noDescription.task as { subtasks: Array<Record<string, unknown>> }).subtasks[0]).not.toHaveProperty('description')
    expect(noLatest.task).not.toHaveProperty('latestExecution')
    expect((noLatest.task as { executions?: unknown[] }).executions).toHaveLength(1)
    expect(unknown).toMatchObject({ ok: false, code: 'invalid-fields' })
    expect(String(unknown.message)).toContain('notAField')
  })
})

describe('task_board_create', () => {
  it('user creating a subtask gets the parent execution targets inherited', async () => {
    // Given a parent pinned to a permission, a model and a reasoning effort
    const live = harness()
    await call(live, 'task_board_create', { title: 'parent', permission: 'workspace-write', model: 'p/m', reasoningEffort: 'high' })
    const parentId = await onlyTaskId(live)

    // When the user creates a subtask without its own targets
    const created = await call(live, 'task_board_create', { title: 'child', parentId })

    // Then the subtask stores the parent model and effort plus the link, while
    const task = created.task as { parentId: string; permission?: string; model: string; reasoningEffort?: string }
    expect(created.ok).toBe(true)
    expect(task.parentId).toBe(parentId)
    expect(task.model).toBe('p/m')
    expect(task.reasoningEffort).toBe('high')
    expect(task.permission).toBeUndefined()
  })

  it('operator setting and clearing a card reasoning effort through the tool surface', async () => {
    // Given a card that pins a model
    const live = harness()
    const created = await call(live, 'task_board_create', { title: 'card', model: 'p/m' })
    const taskId = (created.task as { id: string }).id

    // When the operator sets an effort, reads the card, then clears it
    // When the operator sets an effort, reads the card, then clears it
    const pinned = await call(live, 'task_board_update', { taskId, reasoningEffort: 'high' })
    const read = await call(live, 'task_board_get', { taskId })
    const cleared = await call(live, 'task_board_update', { taskId, reasoningEffort: '' })

    expect(pinned.ok).toBe(true)
    expect((pinned.task as { reasoningEffort?: string }).reasoningEffort).toBe('high')
    expect((read.task as { reasoningEffort?: string }).reasoningEffort).toBe('high')
    expect(cleared.ok).toBe(true)
    expect((cleared.task as { reasoningEffort?: string }).reasoningEffort).toBeUndefined()
  })

  it('user creating a subtask of a subtask is refused at the default depth', async () => {
    // Given a root with one subtask on a default-depth board
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const rootId = await onlyTaskId(live)
    await call(live, 'task_board_create', { title: 'child', parentId: rootId })
    const list = await call(live, 'task_board_list')
    const childId = (list.tasks as Array<{ id: string; title: string }>).find(task => task.title === 'child')?.id as string

    // When the user creates a subtask of that subtask
    const refused = await call(live, 'task_board_create', { title: 'grand', parentId: childId })

    // Then the Host refuses it and the board keeps two cards
    expect(refused.ok).toBe(false)
    expect(String(refused.message)).toContain('depth limit (1)')
    expect((await call(live, 'task_board_list')).total).toBe(2)
  })

  it('operator raising the depth limit lets the same subtask of a subtask through', async () => {
    // Given a board configured for two subtask levels
    const live = harness({ maxSubtaskDepth: 2 })
    await call(live, 'task_board_create', { title: 'root' })
    const rootId = await onlyTaskId(live)
    await call(live, 'task_board_create', { title: 'child', parentId: rootId })
    const list = await call(live, 'task_board_list')
    const childId = (list.tasks as Array<{ id: string; title: string }>).find(task => task.title === 'child')?.id as string

    // When the operator creates the deeper card
    const created = await call(live, 'task_board_create', { title: 'grand', parentId: childId })

    // Then the deeper link is accepted
    expect(created.ok).toBe(true)
    expect((created.task as { parentId: string }).parentId).toBe(childId)
  })
})

describe('task_board_set_parent', () => {
  it('user links an existing card under a parent and detaches it again', async () => {
    // Given a root and a free card
    const live = harness()
    await call(live, 'task_board_create', { title: 'parent' })
    const parentId = await onlyTaskId(live)
    await call(live, 'task_board_create', { title: 'free' })
    const list = await call(live, 'task_board_list')
    const freeId = (list.tasks as Array<{ id: string; title: string }>).find(task => task.title === 'free')?.id as string

    // When the user links, then detaches
    // When the user links, then detaches
    const linked = await call(live, 'task_board_set_parent', { taskId: freeId, parentId })
    const detached = await call(live, 'task_board_set_parent', { taskId: freeId, parentId: '' })

    expect((linked.task as { parentId?: string }).parentId).toBe(parentId)
    expect((detached.task as { parentId?: string }).parentId).toBeUndefined()
  })
})

describe('task_board_run', () => {
  it('user running a card starts a session for that card alone and names its subtasks', async () => {
    // Given a root with two subtasks
    const live = harness()
    await call(live, 'task_board_create', { title: 'root', prompt: 'do root' })
    const rootId = await onlyTaskId(live)
    await call(live, 'task_board_create', { title: 'a', parentId: rootId, prompt: 'do a' })
    await call(live, 'task_board_create', { title: 'b', parentId: rootId, prompt: 'do b' })

    // When the user runs the root
    const run = await call(live, 'task_board_run', { taskId: rootId })

    // Then only the root is reported as started, in a run group of its own, and
    expect(run.ok).toBe(true)
    expect((run.started as unknown[]).length).toBe(1)
    const detail = await call(live, 'task_board_get', { taskId: rootId })
    const task = detail.task as { latestExecution?: { cascade?: boolean }; subtaskCount?: number }
    expect(task.subtaskCount).toBe(2)
    expect(task.latestExecution?.cascade).toBe(true)
  })

  it('user reading the running card back sees its own session attached', async () => {
    // Given a running card that still has an unfinished subtask
    const live = harness()
    await call(live, 'task_board_create', { title: 'root', prompt: 'do root' })
    const rootId = await onlyTaskId(live)
    await call(live, 'task_board_create', { title: 'a', parentId: rootId, prompt: 'do a' })
    await call(live, 'task_board_run', { taskId: rootId })

    // When the user lists the running column
    // Then it holds exactly the card that was run, with a real session id, and
    await vi.waitFor(async () => {
      const running = await call(live, 'task_board_list', { status: 'running' })
      const tasks = running.tasks as Array<{ latestExecution?: { sessionId?: string } }>
      expect(tasks.length).toBe(1)
      expect(typeof tasks[0].latestExecution?.sessionId).toBe('string')
    })
    const todo = await call(live, 'task_board_list', { status: 'todo' })
    expect((todo.tasks as Array<{ title: string }>).map(task => task.title)).toEqual(['a'])
  })

  it('user asking to run an unconfirmed elevated card is refused with confirmation-required', async () => {
    // Given a deployment whose session default is workspace-write, one card
    const live = harness({ sessionDefaultPermission: 'workspace-write' })
    await call(live, 'task_board_create', { title: 'allowed', permission: 'workspace-write' })
    await call(live, 'task_board_create', { title: 'danger', permission: 'danger-full-access' })
    const list = await call(live, 'task_board_list')
    const dangerId = (list.tasks as Array<{ id: string; title: string }>).find(task => task.title === 'danger')?.id as string

    // When the user runs the gated card
    const run = await call(live, 'task_board_run', { taskId: dangerId })

    // Then the gate refuses it and the card never enters the running column
    expect(run.ok).toBe(false)
    expect(run.code).toBe('confirmation-required')
    const detail = await call(live, 'task_board_get', { taskId: dangerId })
    expect((detail.task as { status: string }).status).toBe('todo')
    expect((detail.task as { permissionPending?: boolean }).permissionPending).toBe(true)
  })

  it('user running a card pinned at the configured session default is allowed through', async () => {
    // Given a deployment whose session default is workspace-write and a card at that level
    const live = harness({ sessionDefaultPermission: 'workspace-write' })
    await call(live, 'task_board_create', { title: 'allowed', permission: 'workspace-write' })
    const taskId = await onlyTaskId(live)

    // When the user runs it
    const run = await call(live, 'task_board_run', { taskId })

    // Then no confirmation is demanded
    expect(run.ok).toBe(true)
    expect((run.started as unknown[]).length).toBe(1)
  })

  it('user whose run carries the calling session id gets it recorded on the execution', async () => {
    // Given a plain card
    const live = harness()
    await call(live, 'task_board_create', { title: 'root', prompt: 'do root' })
    const taskId = await onlyTaskId(live)

    // When the run is issued by an agent session
    await call(live, 'task_board_run', { taskId }, { agent: { session: { id: 'session-claimer' } } })

    // Then the audit stamp names that session
    const detail = await call(live, 'task_board_get', { taskId })
    const executions = (detail.task as { executions: Array<{ initiatedBy?: string }> }).executions
    expect(executions[0]?.initiatedBy).toBe('session-claimer')
  })

  it('operator running a card waits for a delayed session binding and gets the non-empty session id in started', async () => {
    // Given a Host whose session creation completes only when released
    let openGate: (() => void) | undefined
    let createStarted = false
    const gate = new Promise<void>(resolve => { openGate = resolve })
    const live = harness({
      createSession: async sessionId => {
        createStarted = true
        await gate
        return { sessionId: 'bound-' + sessionId }
      },
    })
    await call(live, 'task_board_create', { title: 'delayed', prompt: 'do delayed' })
    const taskId = await onlyTaskId(live)

    // When the operator runs it while session creation is still pending
    let returned = false
    const pending = call(live, 'task_board_run', { taskId }).then(result => {
      returned = true
      return result
    })
    await vi.waitFor(() => { expect(createStarted).toBe(true) })
    expect(returned).toBe(false)

    // Then releasing the session lets the same run call answer with the bound id, without a get
    openGate?.()
    const run = await pending
    const started = run.started as Array<Record<string, unknown>>
    expect(run.ok).toBe(true)
    expect(run.sessionPending).toBeUndefined()
    expect(started).toHaveLength(1)
    expect(started[0]).toMatchObject({ taskId, title: 'delayed', sessionId: 'bound-session-1' })
    expect(typeof started[0]?.executionId).toBe('string')
    expect((run.task as { latestExecution?: { sessionId?: string } }).latestExecution?.sessionId).toBe('bound-session-1')
  })

  it('operator bounding the wait gets a pending execution handle before a late session binds', async () => {
    // Given a Host whose session creation stays pending beyond the requested wait
    let openGate: (() => void) | undefined
    const gate = new Promise<void>(resolve => { openGate = resolve })
    const live = harness({
      createSession: async sessionId => {
        await gate
        return { sessionId }
      },
    })
    await call(live, 'task_board_create', { title: 'slow', prompt: 'do slow' })
    const taskId = await onlyTaskId(live)

    // When the operator limits how long the run call waits for session creation
    const run = await call(live, 'task_board_run', { taskId, waitForSessionMs: 10 })
    const started = run.started as Array<Record<string, unknown>>

    // Then the call returns an explicit pending handle with the execution id for later inspection
    expect(run).toMatchObject({ ok: true, sessionPending: true })
    expect(started).toHaveLength(1)
    expect(started[0]).toMatchObject({ taskId, title: 'slow', sessionPending: true })
    expect(started[0]?.sessionId).toBeUndefined()
    expect(typeof started[0]?.executionId).toBe('string')
    expect(String(run.note)).toContain('no session was bound')

    // When the late session finally binds, the Host records its id on that same execution
    openGate?.()
    await vi.waitFor(() => {
      const execution = live.host.snapshot().tasks.find(task => task.id === taskId)?.executions[0]
      expect(execution?.id).toBe(started[0]?.executionId)
      expect(execution?.sessionId).toBe('session-1')
    })
  })

  it('operator running a card whose launch fails before session creation is released by settlement instead of waiting', async () => {
    // Given a Host that fails session creation before returning an id
    const live = harness({ createSession: async () => { throw new Error('session create failed') } })
    await call(live, 'task_board_create', { title: 'doomed', prompt: 'cannot start' })
    const taskId = await onlyTaskId(live)

    // When the operator runs the card
    const run = await call(live, 'task_board_run', { taskId })
    const started = run.started as Array<Record<string, unknown>>

    // Then the wait wakes on settlement and reports the failed execution without a pending session marker
    expect(run.ok).toBe(true)
    expect(run.sessionPending).toBeUndefined()
    expect(started).toEqual([expect.objectContaining({ taskId, title: 'doomed', result: 'failed' })])
    expect(started[0]).not.toHaveProperty('sessionId')
    expect(started[0]).not.toHaveProperty('sessionPending')
    expect((run.task as { status: string }).status).toBe('failed')
  })
})

describe('task_board_manage', () => {
  it('user archiving a parent takes its subtask tree off the board', async () => {
    // Given a root with one subtask
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const rootId = await onlyTaskId(live)
    await call(live, 'task_board_create', { title: 'child', parentId: rootId })

    // When the user archives the parent and then lists the archive
    // When the user archives the parent and then lists the archive
    await call(live, 'task_board_manage', { taskId: rootId, action: 'archive' })
    const archived = await call(live, 'task_board_list', { includeArchived: true })

    const tasks = archived.tasks as Array<{ archivedAt?: number }>
    expect(tasks.every(task => task.archivedAt === NOW)).toBe(true)
    expect((await call(live, 'task_board_list')).total).toBe(0)
  })

  it('user deleting a parent that still has subtasks is refused', async () => {
    // Given a root with one subtask
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const rootId = await onlyTaskId(live)
    await call(live, 'task_board_create', { title: 'child', parentId: rootId })

    // When the user deletes the parent
    const removed = await call(live, 'task_board_manage', { taskId: rootId, action: 'delete' })

    // Then the Host refuses and both cards survive
    expect(removed.ok).toBe(false)
    expect(String(removed.message)).toContain('subtasks')
    expect((await call(live, 'task_board_list')).total).toBe(2)
  })

  it('user seeing tool schemas and board counts finds only the four canonical columns and no legacy move names', async () => {
    // Given cards spread across todo, done, failed and archived
    const live = harness()
    await call(live, 'task_board_create', { title: 'keep-todo' })
    await call(live, 'task_board_create', { title: 'to-done' })
    await call(live, 'task_board_create', { title: 'to-failed' })
    await call(live, 'task_board_create', { title: 'to-archive' })
    const all = (await call(live, 'task_board_list')).tasks as Array<{ id: string; title: string }>
    const byTitle = (title: string): string => all.find(task => task.title === title)?.id ?? ''
    await call(live, 'task_board_manage', { taskId: byTitle('to-done'), action: 'move-done' })
    await call(live, 'task_board_manage', { taskId: byTitle('to-failed'), action: 'move-failed' })
    await call(live, 'task_board_manage', { taskId: byTitle('to-archive'), action: 'archive' })

    // When reading list output, list/manage schemas and manage description
    const listed = await call(live, 'task_board_list')
    const listTool = live.tools.find(t => t.name === 'task_board_list')
    const manageTool = live.tools.find(t => t.name === 'task_board_manage')
    if (listTool === undefined || manageTool === undefined) throw new Error('missing board list or manage tool')
    const counts = (listed.board as { counts: Record<string, number> }).counts
    const listProps = (listTool.parameters as { properties?: Record<string, { enum?: string[] }> }).properties
    const manageProps = (manageTool.parameters as { properties?: Record<string, { enum?: string[] }> }).properties

    // Then counts and status enum have the four columns and archived only, and manage advertises only canonical actions
    expect(counts).toEqual({ todo: 1, running: 0, done: 1, failed: 1, archived: 1 })
    expect(listProps?.status?.enum).toEqual(['todo', 'running', 'done', 'failed'])
    expect(manageProps?.action?.enum).toEqual(['move-todo', 'move-running', 'move-done', 'move-failed', 'archive', 'restore', 'delete', 'settle', 'record-external-outcome'])
    expect(manageTool.description).not.toContain('move-backlog')
    expect(manageTool.description).not.toContain('move-review')
    expect(manageTool.description).toContain('after a 4s stability hold')
    expect(manageTool.description).toContain('manual settle returns a card to todo')
  })

  it('user calling retired move-backlog, move-review or legacy list statuses hits the schema enum gate before the handler', async () => {
    // Given a card in the todo column
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const taskId = await onlyTaskId(live)

    // When calling legacy action strings or legacy status filter through the tool definition
    // Then defineTool parameter validation throws before userExecute runs and the card stays in todo
    await expect(call(live, 'task_board_manage', { taskId, action: 'move-backlog' })).rejects.toThrow(/invalid arguments/)
    await expect(call(live, 'task_board_manage', { taskId, action: 'move-review' })).rejects.toThrow(/invalid arguments/)
    await expect(call(live, 'task_board_list', { status: 'backlog' })).rejects.toThrow(/invalid arguments/)
    expect((await call(live, 'task_board_get', { taskId })).task).toMatchObject({ status: 'todo' })
  })

  it('user marking a card done declares completion without a run', async () => {
    // Given a card in the todo column
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const taskId = await onlyTaskId(live)

    // When the user records work that finished outside the board
    const moved = await call(live, 'task_board_manage', { taskId, action: 'move-done' })

    // Then the card reports the done column and holds no execution record
    expect(moved.ok).toBe(true)
    expect((moved.task as { status: string }).status).toBe('done')
    expect((moved.task as { executionCount: number }).executionCount).toBe(0)
  })

  it('user reporting work finished outside this Host gets a recorded outcome in the run history', async () => {
    // Given a card that was never run here
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const taskId = await onlyTaskId(live)

    // When the calling agent records the outcome it reached with its own model
    const recorded = await call(live, 'task_board_manage', {
      taskId, action: 'record-external-outcome', result: 'succeeded', initiatedBy: 'codex', summary: 'shipped it',
    })

    // Then the card is done AND the model reads back one recorded execution
    expect(recorded.ok).toBe(true)
    expect((recorded.task as { status: string }).status).toBe('done')
    const detail = await call(live, 'task_board_get', { taskId })
    const executions = (detail.task as { executions: Array<{ result?: string; external?: boolean; initiatedBy?: string; sessionId?: string }> }).executions
    expect(executions).toHaveLength(1)
    expect(executions[0]).toMatchObject({ result: 'succeeded', external: true, initiatedBy: 'codex' })
    expect(executions[0].sessionId).toBeUndefined()
  })

  it('user reporting an external outcome for a card this Host is running is refused', async () => {
    // Given a card the Host is executing
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const taskId = await onlyTaskId(live)
    await call(live, 'task_board_run', { taskId })

    // When the agent tries to write the terminal verdict over the live run
    const refused = await call(live, 'task_board_manage', {
      taskId, action: 'record-external-outcome', result: 'succeeded', initiatedBy: 'codex',
    })

    // Then the Host keeps the card and says why
    expect(refused.ok).toBe(false)
    expect(refused.message).toContain('running task cannot receive an external outcome')
    expect((await call(live, 'task_board_get', { taskId })).task).toMatchObject({ status: 'running' })
  })

  it('user recording an external outcome without naming who finished it is refused', async () => {
    // Given a card nobody has run
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const taskId = await onlyTaskId(live)

    // When the agent omits the caller, and then omits the verdict
    // When the agent omits the caller, and then omits the verdict
    const noCaller = await call(live, 'task_board_manage', { taskId, action: 'record-external-outcome', result: 'succeeded' })
    const noVerdict = await call(live, 'task_board_manage', { taskId, action: 'record-external-outcome', initiatedBy: 'codex' })

    expect(noCaller.ok).toBe(false)
    expect(noCaller.message).toContain('initiatedBy')
    expect(noVerdict.ok).toBe(false)
    expect(noVerdict.message).toContain('result')
    expect((await call(live, 'task_board_get', { taskId })).task).toMatchObject({ status: 'todo' })
  })


  it('user parks a card in the running column and sees it there without a run', async () => {
    // Given a card in the todo column
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const taskId = await onlyTaskId(live)

    // When the user records work that is under way outside the board
    const moved = await call(live, 'task_board_manage', { taskId, action: 'move-running' })

    // Then the card reports the running column and holds no execution record
    expect(moved.ok).toBe(true)
    expect((moved.task as { status: string }).status).toBe('running')
    expect((moved.task as { executionCount: number }).executionCount).toBe(0)
  })
})

describe('task_board_schedule', () => {
  it('user arming a cron schedule sees the next run, and disarming clears it', async () => {
    // Given a plain card
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const taskId = await onlyTaskId(live)

    // When the user arms and then disarms a cron schedule
    // When the user arms and then disarms a cron schedule
    const armed = await call(live, 'task_board_schedule', { taskId, enabled: true, cron: '0 9 * * *' })
    const disarmed = await call(live, 'task_board_schedule', { taskId, enabled: false })

    const schedule = armed.schedule as { enabled: boolean; cron: string; nextRunAt?: number }
    expect(schedule.enabled).toBe(true)
    expect(schedule.cron).toBe('0 9 * * *')
    expect(typeof schedule.nextRunAt).toBe('number')
    expect((disarmed.schedule as { enabled: boolean }).enabled).toBe(false)
  })

  it('user arming a rule in an explicit zone sees that zone on the schedule', async () => {
    // Given a plain card
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const taskId = await onlyTaskId(live)

    // When the user arms a rule pinned to a zone
    const armed = await call(live, 'task_board_schedule', {
      taskId, enabled: true, cron: '0 9 * * *', timeZone: 'Asia/Shanghai',
    })

    // Then the schedule reports the stored zone alongside the expression
    const schedule = armed.schedule as { enabled: boolean; cron: string; timeZone?: string; nextRunAt?: number }
    expect(schedule.enabled).toBe(true)
    expect(schedule.cron).toBe('0 9 * * *')
    expect(schedule.timeZone).toBe('Asia/Shanghai')
    expect(typeof schedule.nextRunAt).toBe('number')
  })

  it('user clearing the time zone with an empty string gets the stored zone removed', async () => {
    // Given a card whose rule is pinned to a zone
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const taskId = await onlyTaskId(live)
    await call(live, 'task_board_schedule', { taskId, enabled: true, cron: '0 9 * * *', timeZone: 'Asia/Shanghai' })

    // When the model clears it with an empty string
    const cleared = await call(live, 'task_board_schedule', { taskId, timeZone: '' })

    // Then no zone is stored any more
    expect((cleared.schedule as { timeZone?: string }).timeZone).toBeUndefined()
  })

  it('user arming a rule with an unusable zone is refused and the rule stays unset', async () => {
    // Given a card
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const taskId = await onlyTaskId(live)

    // When the model names a zone that cannot resolve
    const refused = await call(live, 'task_board_schedule', { taskId, enabled: true, cron: '0 9 * * *', timeZone: 'Nowhere/Nope' })

    // Then the action is refused and no rule was written
    expect(refused.ok).toBe(false)
    const get = await call(live, 'task_board_get', { taskId })
    expect((get.task as { schedule?: unknown }).schedule).toBeUndefined()
  })

  it('user arming a one-shot from the conversation sees its planned instant and budget', async () => {
    // Given a plain card and a future instant
    const live = harness()
    await call(live, 'task_board_create', { title: 'once' })
    const taskId = await onlyTaskId(live)
    const at = NOW + 3_600_000

    // When the model arms a single planned instant
    const armed = await call(live, 'task_board_schedule', { taskId, mode: 'once', at, enabled: true })

    // Then the rule is a one-shot: no cron, one run budgeted, armed at the instant
    const schedule = armed.schedule as { enabled: boolean; mode: string; at?: number; cron?: string; runCount: number; nextRunAt?: number }
    expect(schedule.mode).toBe('once')
    expect(schedule.at).toBe(at)
    expect(schedule.cron).toBeUndefined()
    expect(schedule.runCount).toBe(0)
    expect(schedule.nextRunAt).toBe(at)
  })

  it('user capping a recurring rule from the conversation carries and clears the cap', async () => {
    // Given a plain card
    const live = harness()
    await call(live, 'task_board_create', { title: 'capped' })
    const taskId = await onlyTaskId(live)

    // When the model caps the rule and then clears the cap with 0
    // When the model caps the rule and then clears the cap with 0
    const capped = await call(live, 'task_board_schedule', { taskId, enabled: true, cron: '* * * * *', maxRuns: 2 })
    expect((capped.schedule as { maxRuns?: number }).maxRuns).toBe(2)
    const cleared = await call(live, 'task_board_schedule', { taskId, maxRuns: 0 })
    expect((cleared.schedule as { maxRuns?: number }).maxRuns).toBeUndefined()

    const past = await call(live, 'task_board_schedule', { taskId, mode: 'once', at: NOW - 1_000, enabled: true })
    expect(past.ok).toBe(false)
  })

  it('user arming a schedule on an unknown card is told the card is missing', async () => {
    // Given an empty board
    const live = harness()

    // When the user arms a schedule for a card that does not exist
    const refused = await call(live, 'task_board_schedule', { taskId: 'no-such-task', enabled: true, cron: '0 9 * * *' })

    // Then the refusal names the missing card
    expect(refused.ok).toBe(false)
    expect(refused.code).toBe('task-not-found')
  })
})


describe('inherited permission bindings', () => {
  it('user running a subtask under a confirmed parent is allowed through', async () => {
    // Given a parent the human confirmed at danger-full-access and a subtask under it
    const live = harness({ sessionDefaultPermission: 'read-only' })
    await call(live, 'task_board_create', { title: 'parent', permission: 'danger-full-access' })
    const snapshot = live.host.snapshot()
    const parentId = snapshot.tasks[0]?.id as string
    await call(live, 'task_board_create', { title: 'child', parentId })
    const childId = (await call(live, 'task_board_list')).tasks as Array<{ id: string; title: string }>
    const subtaskId = childId.find(task => task.title === 'child')?.id as string
    live.host.apply('human-confirm', { kind: 'confirm-permission', taskId: parentId })

    // When the user runs the subtask
    const run = await call(live, 'task_board_run', { taskId: subtaskId })

    // Then the attached parent binding carries its confirmation to the child
    expect(run.ok).toBe(true)
  })

  it('user running a subtask whose inherited parent binding is unconfirmed is refused', async () => {
    // Given an elevated parent that no human has confirmed, and a subtask under it
    const live = harness({ sessionDefaultPermission: 'read-only' })
    await call(live, 'task_board_create', { title: 'parent', permission: 'danger-full-access' })
    const parentId = live.host.snapshot().tasks[0]?.id as string
    await call(live, 'task_board_create', { title: 'child', parentId })
    const listed = (await call(live, 'task_board_list')).tasks as Array<{ id: string; title: string }>
    const childId = listed.find(task => task.title === 'child')?.id as string

    // When the user runs the subtask
    const run = await call(live, 'task_board_run', { taskId: childId })

    // Then the inherited binding is gated exactly like a directly pinned one
    expect(run.ok).toBe(false)
    expect(run.code).toBe('confirmation-required')
  })

  it('user detaching a subtask with an inherited binding leaves nothing elevated on it', async () => {
    // Given a confirmed elevated parent and a subtask that never pinned its own permission
    const live = harness({ sessionDefaultPermission: 'read-only' })
    await call(live, 'task_board_create', { title: 'parent', permission: 'danger-full-access' })
    const parentId = live.host.snapshot().tasks[0]?.id as string
    await call(live, 'task_board_create', { title: 'child', parentId })
    const listed = (await call(live, 'task_board_list')).tasks as Array<{ id: string; title: string }>
    const childId = listed.find(task => task.title === 'child')?.id as string
    live.host.apply('human-confirm', { kind: 'confirm-permission', taskId: parentId })

    // When the agent detaches the subtask
    await call(live, 'task_board_set_parent', { taskId: childId, parentId: '' })
    const detail = await call(live, 'task_board_get', { taskId: childId })
    const task = detail.task as { parentId?: string; permission?: string; permissionConfirmedAt?: number }

    // Then the card is a root holding neither the binding nor the confirmation,
    expect(task.parentId).toBeUndefined()
    expect(task.permission).toBeUndefined()
    expect(task.permissionConfirmedAt).toBeUndefined()
  })
})

describe('task registration rebinding', () => {
  it('operator whose tool registry provider is replaced gets the tools registered again', () => {
    // Given an activation served by one registry instance
    const live = activate(Config({ enabled: true }), true)
    activations.push(live)
    const registered = live.registered.length
    expect(live.registered).toEqual(expect.arrayContaining([...TASK_BOARD_TOOL_NAMES]))
    expect(registered).toBeGreaterThanOrEqual(TASK_BOARD_TOOL_NAMES.length)

    // When cordis unloads that provider fiber and re-runs the injected callback
    live.replaceRegistry()

    // Then the new registry receives the tools instead of the guard short-circuiting
    expect(live.registered).toHaveLength(registered)
  })
})
describe('team runs are gone from the tool surface', () => {
  it('user creating a card never gets a team opt-in even when the argument is sent', async () => {
    // Given a fresh board
    const live = harness()

    // When a caller still sends the retired argument
    const created = await call(live, 'task_board_create', { title: 'root', teamRun: true })

    // Then the card carries no team opt-in, and the tool surface advertises none
    expect(created.ok).toBe(true)
    const task = created.task as { id: string; teamRun?: boolean }
    expect(task.teamRun).toBeUndefined()
    const run = await call(live, 'task_board_run', { taskId: task.id })
    expect(run.ok).toBe(true)
  })

  it('user reading the tool definitions finds no teamRun parameter and no team wording', () => {
    // Given a live board service
    const live = harness()

    // When the whole surface is read
    // Then no tool offers the retired team opt-in, and the run tool states the
    for (const definition of live.tools) {
      expect(JSON.stringify(definition.parameters ?? {})).not.toContain('teamRun')
      expect(definition.description).not.toContain('Agent Team')
    }
    const run = live.tools.find(definition => definition.name === 'task_board_run')
    expect(run?.description).toContain('ONE session')
    expect(run?.description).toContain('subagent')
    const manage = live.tools.find(definition => definition.name === 'task_board_manage')
    expect(manage?.description).toContain('backfill every subtask card')
  })
})

describe('task_board_update', () => {
  it('user editing one field leaves the other fields untouched', async () => {
    // Given a card with content and a pinned model
    const live = harness()
    await call(live, 'task_board_create', { title: 'root', description: 'keep me', prompt: 'do root', model: 'p/m' })
    const taskId = await onlyTaskId(live)

    // When the user changes only the title
    const updated = await call(live, 'task_board_update', { taskId, title: 'renamed' })

    // Then the title changed and the description, prompt and model survived
    const task = updated.task as { title: string; description: string; prompt: string; model: string }
    expect(task.title).toBe('renamed')
    expect(task.description).toBe('keep me')
    expect(task.prompt).toBe('do root')
    expect(task.model).toBe('p/m')
  })

  it('user clearing the pinned permission with an empty value falls back to the session default', async () => {
    // Given a card pinned to a permission
    const live = harness()
    await call(live, 'task_board_create', { title: 'root', permission: 'workspace-write' })
    const taskId = await onlyTaskId(live)

    // When the user clears the field
    const updated = await call(live, 'task_board_update', { taskId, permission: '' })

    // Then no permission pin remains
    expect((updated.task as { permission?: string }).permission).toBeUndefined()
  })

  it('user clearing the pinned permission with session-default falls back to the session default', async () => {
    // Given a card pinned to a permission
    const live = harness()
    await call(live, 'task_board_create', { title: 'root', permission: 'workspace-write' })
    const taskId = await onlyTaskId(live)

    // When the user names the session default explicitly
    const updated = await call(live, 'task_board_update', { taskId, permission: 'session-default' })

    // Then no permission pin remains
    expect((updated.task as { permission?: string }).permission).toBeUndefined()
  })

  it('user pinning a legal permission persists it on the card', async () => {
    // Given a card pinned to one permission
    const live = harness()
    await call(live, 'task_board_create', { title: 'root', permission: 'workspace-write' })
    const taskId = await onlyTaskId(live)

    // When the user pins another legal permission
    const updated = await call(live, 'task_board_update', { taskId, permission: 'danger-full-access' })

    // Then the new binding is stored
    expect((updated.task as { permission?: string }).permission).toBe('danger-full-access')
  })

  it('user pinning an invalid permission is refused without a partial update', async () => {
    // Given a card with a pinned permission, a model and its original title
    const live = harness()
    await call(live, 'task_board_create', { title: 'root', permission: 'workspace-write', model: 'p/keep' })
    const taskId = await onlyTaskId(live)

    // When the user sends an invalid permission alongside other changes
    const refused = await call(live, 'task_board_update', {
      taskId,
      title: 'renamed',
      model: 'p/changed',
      permission: 'owner',
    })

    // Then the call is refused and no field was written
    expect(refused).toMatchObject({ ok: false, code: 'invalid-permission' })
    const detail = await call(live, 'task_board_get', { taskId })
    const task = detail.task as { title: string; permission?: string; model?: string }
    expect(task.title).toBe('root')
    expect(task.permission).toBe('workspace-write')
    expect(task.model).toBe('p/keep')
  })

  it('user editing another field leaves the pinned permission unchanged', async () => {
    // Given a card pinned to a permission
    const live = harness()
    await call(live, 'task_board_create', { title: 'root', permission: 'workspace-write' })
    const taskId = await onlyTaskId(live)

    // When the user edits only the title
    const updated = await call(live, 'task_board_update', { taskId, title: 'renamed' })

    // Then the permission binding is untouched
    expect((updated.task as { permission?: string }).permission).toBe('workspace-write')
  })

  it('user submitting an edit with no fields at all gets a refusal', async () => {
    // Given a card
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const taskId = await onlyTaskId(live)

    // When the user submits an empty patch
    const refused = await call(live, 'task_board_update', { taskId })

    // Then nothing is written and the refusal says why
    expect(refused.ok).toBe(false)
    expect(refused.code).toBe('nothing-to-change')
  })
})

describe('board switched off', () => {
  it('operator switching the board off makes a tool call fail closed', async () => {
    // Given a card on an active board
    const live = harness()
    await call(live, 'task_board_create', { title: 'root' })
    const taskId = await onlyTaskId(live)

    // When the operator switches the board off and the agent runs the card
    live.host.setConfiguration(false, false)
    const refused = await call(live, 'task_board_run', { taskId })

    // Then the Host refuses the work instead of executing it
    expect(refused.ok).toBe(false)
    expect(String(refused.message)).toContain('disabled')
  })
})

// Volatile references share this write protocol across cosmokit copies.
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

interface Activation {
  registered: string[]
  commit: (field: 'enabled', value: boolean) => void
  replaceRegistry: () => void
  dispose: () => void
}

function activate(config: ReturnType<typeof Config>, registry: boolean): Activation {
  const registered: string[] = []
  const disposers: Array<() => void> = []
  let volatileListener: (() => void) | undefined
  let injectCallback: (() => unknown) | undefined
  let injectDisposer: (() => void) | undefined
  const tools = {
    register: (tool: ToolDefinition) => {
      registered.push(tool.name)
      return () => {
        const index = registered.indexOf(tool.name)
        if (index >= 0) registered.splice(index, 1)
      }
    },
  }
  const callInject = (): void => {
    const dispose = injectCallback?.()
    injectDisposer = typeof dispose === 'function' ? dispose as () => void : undefined
  }
  const ctx = {
    typertGateway: gateway(),
    workspaceRegistry: {},
    agents: { get: () => undefined },
    commands: { execute: async () => undefined },
    get: (name: string) => name === 'tools' && registry ? tools : undefined,
    inject: (names: readonly string[], callback: () => unknown) => {
      if (!names.includes('tools')) return () => {}
      injectCallback = callback
      callInject()
      return () => { injectDisposer?.(); injectDisposer = undefined }
    },
    systemPrompt: { section: () => () => {} },
    webServer: { register: () => () => {} },
    effect: (body: () => unknown) => {
      const dispose = body()
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
    },
    on: (name: string, listener: () => void) => {
      if (name === 'loader/volatile-update') volatileListener = listener
    },
  }
  apply(ctx as never, config)
  return {
    registered,
    commit: (field, value) => {
      const ref = config[field] as unknown as Record<symbol, (next: unknown) => void>
      ref[VOLATILE_WRITE](value)
      volatileListener?.()
    },
    replaceRegistry: () => {
      injectDisposer?.()
      injectDisposer = undefined
      registered.splice(0)
      callInject()
    },
    dispose: () => {
      for (const dispose of disposers.splice(0)) dispose()
      injectDisposer?.()
      injectDisposer = undefined
    },
  }
}

describe('tool registration lifecycle', () => {
  it('operator switching the board off unregisters the agent tools and back on restores them', () => {
    // Given an activated board whose runtime serves a tool registry
    const live = activate(Config({ enabled: true }), true)
    activations.push(live)

    // Then every board tool is registered, alongside any provider tools
    const registered = live.registered.length
    expect(live.registered).toEqual(expect.arrayContaining([...TASK_BOARD_TOOL_NAMES]))

    // When the operator switches the board off
    live.commit('enabled', false)

    expect(live.registered).toHaveLength(0)
    live.commit('enabled', true)
    expect(live.registered).toHaveLength(registered)
  })

  it('operator on a runtime without a tool registry still mounts the board', () => {
    // Given a runtime that serves no tool registry
    const live = activate(Config({ enabled: true }), false)
    activations.push(live)

    // When the activation completes
    // Then it registers nothing and does not fail the mount
    expect(live.registered).toHaveLength(0)
  })
})

describe('optional registry resolution', () => {
  it('operator whose context refuses service lookups gets no registry instead of a crash', () => {
    // Given a capture-only context whose service lookup throws
    const refusing = { get: () => { throw new Error('no service layer') } } as unknown as Context

    // When the registry is resolved
    const registry = resolveToolRegistry(refusing)

    // Then the board degrades to no tools instead of throwing
    expect(registry).toBeUndefined()
  })
})


describe('a card whose run a provider takes over', () => {
  function withProvider(live: Harness, options: { refuse?: boolean } = {}): void {
    live.host.registerExtension({
      id: 'remote-test',
      apiVersion: 1,
      start(face) {
        face.launch?.intercept(() => options.refuse === true
          ? { kind: 'refuse', code: 'run-active', reason: 'a run is already in flight' }
          : { kind: 'external' })
      },
      describeTask: task => ({ host: 'box', agent: 'claude', mode: 'direct', canFollowUp: true, localPermission: false, runId: 'r-' + task.id }),
      describeRun: taskId => ({ executionId: 'e-1', runId: 'r-' + taskId, logPath: 'box:/state/runs/r/stdout.log', target: { host: 'box' }, estimatedDurationMs: 1000, next: 'wait with the provider tool' }),
    })
  }

  it('operator running the card gets the provider handle at the top level instead of an empty list', async () => {
    // Given a provider that takes every run over
    const live = harness()
    withProvider(live)
    await call(live, 'task_board_create', { title: 'remote job', prompt: 'p' })
    const taskId = await onlyTaskId(live)

    // When the card is run through the board tool
    const run = await call(live, 'task_board_run', { taskId })

    // Then the handle is lifted to the top level and the note names the next call
    expect(run.ok).toBe(true)
    expect(run.started).toEqual([])
    expect(run).toMatchObject({ executionId: 'e-1', runId: 'r-' + taskId, logPath: 'box:/state/runs/r/stdout.log', estimatedDurationMs: 1000 })
    expect(run.note).toBe('wait with the provider tool')
  })

  it('operator reading list and get sees the provider summary on the card', async () => {
    // Given a provider that describes its cards
    const live = harness()
    withProvider(live)
    await call(live, 'task_board_create', { title: 'remote job', prompt: 'p' })
    const taskId = await onlyTaskId(live)

    // When the card is listed and read
    const list = await call(live, 'task_board_list')
    const get = await call(live, 'task_board_get', { taskId })

    // Then both carry the remote summary, and a card outside the Host reports no pending permission
    const row = (list.tasks as Array<Record<string, unknown>>)[0]
    expect(row?.remote).toMatchObject({ provider: 'remote-test', host: 'box', agent: 'claude', canFollowUp: true })
    expect((get.task as Record<string, unknown>).remote).toMatchObject({ host: 'box' })
    expect(row?.permissionPending).toBeUndefined()
  })

  it('operator running a card the provider refuses hears the provider code', async () => {
    // Given a provider that refuses the launch
    const live = harness()
    withProvider(live, { refuse: true })
    await call(live, 'task_board_create', { title: 'remote job', prompt: 'p' })
    const taskId = await onlyTaskId(live)

    // When the card is run
    const run = await call(live, 'task_board_run', { taskId })

    // Then the refusal carries the stable code and the card did not move
    expect(run).toMatchObject({ ok: false, code: 'run-active', message: 'a run is already in flight' })
    const get = await call(live, 'task_board_get', { taskId })
    expect((get.task as Record<string, unknown>).status).toBe('todo')
  })
})
