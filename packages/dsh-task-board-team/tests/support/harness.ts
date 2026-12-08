/**
 * Compose the production board and provider with the contract-conforming fake hub; only optional capability seams are substituted.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect } from 'vitest'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'
import { HostTaskLedger } from '../../../dsh-task-board/src/host-ledger.ts'
import { TaskBoardHostService } from '../../../dsh-task-board/src/host-service.ts'
import { PowerInhibitor } from '../../../dsh-task-board/src/power-inhibitor.ts'
import { fixtureWorkspaces } from '../../../dsh-task-board/tests/workspace-fixture.ts'
import type { TaskRecord } from '../../../dsh-task-board/src/core/tasks.ts'
import type { TaskBoardExtensionHost } from '../../src/core/contract.ts'
import { processTimers } from '../../src/core/timers.ts'
import type { BoundAgent } from '../../src/host/bindings.ts'
import { createTeamExtension } from '../../src/host/extension.ts'
import { HubClient } from '../../src/host/hub-client.ts'
import type { TeamRuntimeSettings, TeamSyncService } from '../../src/host/service.ts'
import { FakeHub } from './fake-hub.ts'

export const NOW = 1_700_000_000_000

export const FIXTURE_WORKSPACE = 'workspace-fixture'

const roots: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-team-'))
  roots.push(dir)
  return dir
}

export function cleanupHarness(): void {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
}

type GatewayRequest = { namespace: string; method: string; args: Record<string, unknown> }

export interface DeliveredPrompt {
  sessionId: string
  text: string
  mode: string
}

export function scriptedGateway() {
  const prompts: DeliveredPrompt[] = []
  const creates: Array<{ workspaceId?: string; agentPreset?: string }> = []
  const sessions: string[] = []
  let created = 0
  async function invoke(request: GatewayRequest): Promise<unknown> {
    const body = (request.args.request ?? {}) as Record<string, unknown>
    // Serve member presets because the board runner fails closed when a preset cannot resolve.
    if (request.namespace === 'agentPresets' && request.method === 'list') {
      return { presets: [{ id: 'liangshen' }, { id: 'review' }] }
    }
    if (request.namespace === 'models' && request.method === 'catalog') return {}
    if (request.namespace !== 'session') throw new Error('unexpected namespace: ' + request.namespace)
    // Keep opened sessions in the idle roster so rework can continue them.
    if (request.method === 'list') return { items: sessions.map(sessionId => ({ sessionId, running: false })) }
    if (request.method === 'create') {
      created += 1
      creates.push(body as { workspaceId?: string; agentPreset?: string })
      const sessionId = 'session-' + String(created)
      sessions.push(sessionId)
      return { sessionId }
    }
    if (request.method === 'rename') return { title: 'x', seq: 1 }
    if (request.method === 'selectModel') return {}
    if (request.method === 'projections') return { values: {} }
    if (request.method === 'prompt') {
      const content = body.content as Array<{ text: string }>
      prompts.push({ sessionId: String(body.sessionId), text: content[0].text, mode: String(body.mode) })
      return { accepted: true }
    }
    throw new Error('unexpected gateway call: ' + request.method)
  }
  return { gateway: { invoke } as unknown as TypertGateway, prompts, creates }
}

export interface Harness {
  hub: FakeHub
  hubClient: HubClient
  board: TaskBoardHostService
  ledger: HostTaskLedger
  agents: BoundAgent[]
  settings: TeamRuntimeSettings
  prompts: DeliveredPrompt[]
  creates: Array<{ workspaceId?: string; agentPreset?: string }>
  face(): TaskBoardExtensionHost
  service(): TeamSyncService
  tasks(): readonly TaskRecord[]
  release(): void
}

export interface HarnessOptions {
  agents?: readonly BoundAgent[]
  missingMembers?: readonly string[]
  token?: string
  withFollowUp?: boolean
  withRework?: boolean
  withRun?: boolean
  followUpError?: Error
  reworkError?: Error
  /** Default on; false models a board that silently drops draft execution targets. */
  withDraftPreset?: boolean
  questionWaitMinutes?: number
  workspaceId?: string
}

export function boundAgent(overrides: Partial<BoundAgent> = {}): BoundAgent {
  return {
    memberId: 'mem_builder',
    teamId: 'team_1',
    teamName: 'Core',
    name: 'builder',
    preset: 'liangshen',
    workspaceId: FIXTURE_WORKSPACE,
    ...overrides,
  }
}

export function makeHarness(options: HarnessOptions = {}): Harness {
  const hub = new FakeHub()
  const { gateway, prompts, creates } = scriptedGateway()
  const ledger = new HostTaskLedger(tempDir(), () => NOW)
  const board = new TaskBoardHostService(gateway, {
    ledger,
    power: new PowerInhibitor({ platform: 'linux' }),
    now: () => NOW,
    workspaceRegistry: fixtureWorkspaces([FIXTURE_WORKSPACE]),
  })
  const agents = [...(options.agents ?? [boundAgent()])]
  const delivered: Array<{ taskId: string; text: string }> = []
  void delivered
  let captured: TaskBoardExtensionHost | undefined
  let service: TeamSyncService | undefined
  let runCounter = 0

  const hubClient = new HubClient({
    hubUrl: () => 'https://hub.example.com',
    teamId: () => 'team_1',
    token: async () => options.token ?? 'th_host_token',
    fetch: hub.fetch,
  })

  // Mutable settings model volatile writes reaching the running provider without a remount.
  const settings: TeamRuntimeSettings = {
    enabled: true,
    hostname: 'test-host',
    bindings: [],
    ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
    ...(options.questionWaitMinutes === undefined ? {} : { questionWaitMinutes: options.questionWaitMinutes }),
  }

  const extension = createTeamExtension({
    hub: hubClient,
    settings: () => settings,
    resolveAgents: async () => ({
      agents,
      problems: (options.missingMembers ?? []).map(memberId => 'the bound member ' + memberId + ' is not defined'),
    }),
    connect: hub.connect,
    ...(options.withRun === false ? {} : {
      requestRun: (taskId: string) => {
        runCounter += 1
        board.apply('team-run-' + String(runCounter), { kind: 'run', taskId }, 'team-hub')
      },
    }),
    actionSeat: () => options.withRun !== false,
    timers: processTimers,
    now: () => NOW,
    uuid: (() => {
      let counter = 0
      return () => {
        counter += 1
        return 'local-' + String(counter)
      }
    })(),
    onService: live => { service = live },
    log: (message, detail) => { console.error('[harness]', message, detail instanceof Error ? detail.stack : (detail ?? '')) },
  })

  const decorated = {
    ...extension,
    start(host: TaskBoardExtensionHost) {
      const face: TaskBoardExtensionHost = {
        ...host,
        // Remove unsupported capabilities instead of hiding them behind stubs.
        sessions: options.withFollowUp === false
          ? undefined
          : {
              followUp: async (taskId: string, text: string): Promise<void> => {
                if (options.followUpError !== undefined) throw options.followUpError
                await host.sessions?.followUp(taskId, text)
              },
            },
        tasks: {
          ...host.tasks,
          ...(options.withDraftPreset === false
            ? {
                create: (draft: Parameters<typeof host.tasks.create>[0], createOptions?: Parameters<typeof host.tasks.create>[1]) => {
                  const { mode, model, reasoningEffort, ...rest } = draft
                  void mode
                  void model
                  void reasoningEffort
                  return host.tasks.create(rest, createOptions)
                },
              }
            : {}),
          rework: options.withRework === false
            ? undefined
            : (taskId: string, instructions: string, initiator?: string) => {
                if (options.reworkError !== undefined) throw options.reworkError
                host.tasks.rework?.(taskId, instructions, initiator)
              },
        },
      }
      captured = face
      extension.start?.(face)
    },
  }

  const release = board.registerExtension(decorated)

  return {
    hub,
    hubClient,
    board,
    ledger,
    agents,
    settings,
    prompts,
    creates,
    face(): TaskBoardExtensionHost {
      if (captured === undefined) throw new Error('the board did not start the extension')
      return captured
    },
    service(): TeamSyncService {
      if (service === undefined) throw new Error('the provider service is not running')
      return service
    },
    tasks() {
      return ledger.allTasks()
    },
    release() {
      try {
        // Fail the originating spec when any Host call drifted from the frozen samples.
        expect(hub.contractProblems, 'a Host call drifted from the frozen wire samples').toEqual([])
      } finally {
        release()
        board.dispose()
        cleanupHarness()
      }
    },
  }
}

/** Drain promise chains; these flows do not depend on timers. */
export async function flush(turns = 40): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve()
}