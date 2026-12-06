/**
 * The harness uses the production board and gates; only the session gateway is scripted.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'
import { HostTaskLedger } from '../../../dsh-task-board/src/host-ledger.ts'
import { TaskBoardHostService } from '../../../dsh-task-board/src/host-service.ts'
import { PowerInhibitor } from '../../../dsh-task-board/src/power-inhibitor.ts'
import type { ExecutionRecord, NewTaskInput, TaskRecord } from '../../../dsh-task-board/src/core/tasks.ts'
import type { TaskBoardAction } from '../../../dsh-task-board/src/protocol.ts'
import { fixtureWorkspaces } from '../../../dsh-task-board/tests/workspace-fixture.ts'

export const NOW = 1_700_000_000_000

export const WORKSPACE_ID = 'workspace-fixture'

export interface DeliveredPrompt {
  sessionId: string
  text: string
  mode: string
}

type GatewayRequest = { namespace: string; method: string; args: Record<string, unknown> }

function scriptedGateway(): { gateway: TypertGateway; prompts: DeliveredPrompt[] } {
  const prompts: DeliveredPrompt[] = []
  const sessions: string[] = []
  let created = 0
  async function invoke(request: GatewayRequest): Promise<unknown> {
    const body = (request.args.request ?? {}) as Record<string, unknown>
    if (request.namespace === 'agentPresets' && request.method === 'list') {
      return { presets: [{ id: 'liangshen' }, { id: 'review' }] }
    }
    if (request.namespace === 'models' && request.method === 'catalog') return {}
    if (request.namespace !== 'session') throw new Error('unexpected gateway namespace: ' + request.namespace)
    if (request.method === 'list') return { items: sessions.map(sessionId => ({ sessionId, running: false })) }
    if (request.method === 'create') {
      created += 1
      const sessionId = 'session-' + String(created)
      sessions.push(sessionId)
      return { sessionId }
    }
    if (request.method === 'rename') return { title: 'x', seq: 1 }
    if (request.method === 'selectModel') return {}
    if (request.method === 'projections') return { values: {} }
    if (request.method === 'prompt') {
      const content = body.content as Array<{ text: string }>
      prompts.push({ sessionId: String(body.sessionId), text: content[0]?.text ?? '', mode: String(body.mode) })
      return { accepted: true }
    }
    throw new Error('unexpected gateway call: ' + request.method)
  }
  return { gateway: { invoke } as unknown as TypertGateway, prompts }
}

export interface BoardHarness {
  board: TaskBoardHostService
  ledger: HostTaskLedger
  prompts: DeliveredPrompt[]
  createCard(id: string, input: Partial<NewTaskInput>): TaskRecord
  apply(action: Exclude<TaskBoardAction, { kind: 'extension-action' }>, initiator?: string): unknown
  task(taskId: string): TaskRecord | undefined
  tasks(): readonly TaskRecord[]
  dispose(): void
}

export interface BoardOptions {
  /**
   * Disabling sessions makes any unexpected gateway call fail the test.
   */
  sessions?: boolean
}

export function createBoard(options: BoardOptions = {}): BoardHarness {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-board-ssh-'))
  const sessions = options.sessions === true ? scriptedGateway() : undefined
  const gateway = sessions?.gateway ?? ({
    invoke: async () => { throw new Error('this deployment starts no local session, but the board asked one to start') },
  } as unknown as TypertGateway)
  const ledger = new HostTaskLedger(dir, () => NOW)
  const board = new TaskBoardHostService(gateway, {
    ledger,
    power: new PowerInhibitor({ platform: 'linux' }),
    now: () => NOW,
    workspaceRegistry: fixtureWorkspaces([WORKSPACE_ID]),
  })
  let created = 0
  return {
    board,
    ledger,
    prompts: sessions?.prompts ?? [],
    createCard(id, input) {
      created += 1
      board.apply(randomUUID(), {
        kind: 'create',
        id,
        input: {
          title: 'card ' + String(created),
          description: '',
          prompt: 'do the work',
          workspaceId: WORKSPACE_ID,
          ...input,
        },
      })
      const task = ledger.getTask(id)
      if (task === undefined) throw new Error('the board did not store the card ' + id)
      return task
    },
    apply(action, initiator) {
      return board.apply(randomUUID(), action, initiator)
    },
    task: taskId => ledger.getTask(taskId),
    tasks: () => ledger.allTasks(),
    dispose() {
      try {
        board.dispose()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}

export function executionsOf(task: TaskRecord | undefined): ExecutionRecord[] {
  const executions = (task as { executions?: unknown } | undefined)?.executions
  return Array.isArray(executions) ? executions as ExecutionRecord[] : []
}
