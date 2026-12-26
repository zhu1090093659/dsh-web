import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { forAll, type Arbitrary, type Prng } from '../../../shared/testing/pbt.ts'
import { DSH_AGENTS_API_PREFIX, DSH_AGENTS_ROUTE_PATHS } from '../src/protocol.ts'
import {
  SQUAD_FORMATIONS,
  sameFormationAgent,
  planFormation,
  type FormationCandidate,
} from '../src/core/formation.ts'
import {
  applyBriefingGo,
  applyPause,
  claimDispatch,
  createMachineSnapshot,
  reportTasks,
  type FormationMachineSnapshot,
} from '../src/core/formation-machine.ts'
import { makeAgentsRoutes } from '../src/host/routes.ts'
import { buildAgentsTools } from '../src/host/agent-tools.ts'
import { LeadReportMonitor } from '../src/host/lead-monitor.ts'
import { FormationService } from '../src/host/formation-service.ts'
import type { AgentsHostService } from '../src/host/service.ts'
import { AgentsHostService as RealAgentsHostService } from '../src/host/service.ts'
import type { MemberRunGateway } from '../src/host/run-gateway.ts'

const PREFIX = DSH_AGENTS_API_PREFIX

interface RouteReply { status: number; body: Record<string, unknown> }

async function callRoute(
  routes: ReturnType<typeof makeAgentsRoutes>,
  path: string,
  method: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<RouteReply> {
  const route = routes.find(entry => entry.path === path)
  if (route === undefined) throw new Error('missing route ' + path)
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method,
    headers: { host: '127.0.0.1:8099', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...extraHeaders },
    socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage
  return await new Promise<RouteReply>((resolve) => {
    const state = { status: 200 }
    const res = {
      writableEnded: false,
      headersSent: false,
      writeHead(code: number) { state.status = code; this.headersSent = true; return this },
      end(raw?: string) {
        this.writableEnded = true
        resolve({ status: state.status, body: raw === undefined || raw === '' ? {} : JSON.parse(raw) as Record<string, unknown> })
      },
    }
    void route.handler(req, res as unknown as ServerResponse)
  })
}

let root = ''
let ws = ''
let services: Array<{ dispose(): void }> = []

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-agents-formation-surface-'))
  ws = join(root, 'ws')
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'green.mjs'), "process.exit(0)\n")
  writeFileSync(join(ws, 'red.mjs'), "process.stderr.write('SURFACE_RED'); process.exit(3)\n")
  services = []
})

afterEach(() => {
  for (const s of services.splice(0)) {
    try { s.dispose() } catch { }
  }
  rmSync(root, { recursive: true, force: true })
})

function gateway(): MemberRunGateway {
  return {
    listPresets: async () => [{ id: 'standard' }],
    createSession: async () => ({ sessionId: 's-1' }),
    renameSession: async () => undefined,
    applyPermission: async () => undefined,
    selectModel: async () => undefined,
    prompt: async () => undefined,
  }
}

function makeStack(withFormations = true) {
  const host: AgentsHostService = new RealAgentsHostService({ dir: join(root, 'ledger-' + String(Math.random()).slice(2)), gateway: gateway() })
  services.push(host)
  const monitor = new LeadReportMonitor({ agents: () => undefined, timers: { timeout: () => () => undefined } })
  services.push(monitor)
  const formationService = new FormationService({
    dir: join(root, 'formation-store-' + String(Math.random()).slice(2)),
    asks: {
      openAsk: input => monitor.openAsk(input),
      closeAsk: (askId, reason) => monitor.asks.close(askId, reason),
    },
    resolveWorkspaceRoot: input => input.cwd ?? ws,
  })
  services.push(formationService)
  const routes = makeAgentsRoutes(host, undefined, undefined, monitor, withFormations ? formationService : undefined)
  return { host, monitor, formationService, routes }
}

const nodeScript = (name: string) => '"' + process.execPath + '" "' + name + '"'

describe('formation HTTP routes', () => {
  it('operator gets presets, runs start to briefing confirmation to real debrief win over HTTP', async () => {
    // Given live routes with real Loopback fence, When exercising catalog, start, gated step, ask answer and debrief, Then status codes and state transitions match contract.
    const { routes, formationService } = makeStack()

    const catalog = await callRoute(routes, PREFIX + '/squad/formations', 'GET')
    expect(catalog.status).toBe(200)
    expect(catalog.body.ok).toBe(true)
    expect((catalog.body.presets as Array<{ id: string }>).map(item => item.id)).toEqual([...SQUAD_FORMATIONS])

    const badStart = await callRoute(routes, PREFIX + '/squad/formations/start', 'POST', { formation: 'dance', task: 'x' })
    expect(badStart.status).toBe(400)
    expect(badStart.body.code).toBe('invalid-request')

    const start = await callRoute(routes, PREFIX + '/squad/formations/start', 'POST', {
      formation: 'cover',
      task: 'HTTP formation run',
      cwd: ws,
      objectives: [{ command: nodeScript('green.mjs') }],
      candidates: [
        { target: 'harness:claude', name: 'Claude', harness: 'claude', adapter: 'claude' },
        { target: 'harness:codex', name: 'Codex', harness: 'codex', adapter: 'codex' },
      ],
    })
    expect(start.status).toBe(200)
    const operation = start.body.operation as { id: string; phase: string }
    expect(operation.phase).toBe('briefing')
    const askId = start.body.askId as string

    const blocked = await callRoute(routes, PREFIX + '/squad/formations/step', 'POST', {
      operationId: operation.id,
      action: 'start',
      slotKeys: ['engineer-1'],
    })
    expect(blocked.status).toBe(409)
    expect(blocked.body.code).toBe('formation-gate')

    const confirmed = await callRoute(routes, PREFIX + '/asks/answer', 'POST', {
      askId,
      version: 1,
      answers: [{ id: 'briefing', selected: ['Go'] }],
    })
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.ok).toBe(true)

    const duplicate = await callRoute(routes, PREFIX + '/asks/answer', 'POST', {
      askId,
      version: 1,
      answers: [{ id: 'briefing', selected: ['Go'] }],
    })
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.code).toBe('ask-already-answered')

    await formationService.whenIdle()
    const afterConfirm = await callRoute(routes, PREFIX + '/squad/formations/read', 'POST', { operationId: operation.id })
    expect(afterConfirm.status).toBe(200)
    expect((afterConfirm.body.operation as { phase: string }).phase).toBe('battle')

    const debrief = await callRoute(routes, PREFIX + '/squad/formations/debrief', 'POST', { operationId: operation.id })
    expect(debrief.status).toBe(200)
    expect(debrief.body.won).toBe(true)
    expect((debrief.body.operation as { phase: string }).phase).toBe('won')
    expect(debrief.body.text).toContain('PASS')

    const missing = await callRoute(routes, PREFIX + '/squad/formations/read', 'POST', { operationId: 'does-not-exist' })
    expect(missing.status).toBe(404)
    expect(missing.body.code).toBe('formation-not-found')
  })

  it('operator HTTP debrief returns failing objectives as active with lessons and keeps routes fenced', async () => {
    // Given a failing red objective, When debriefed over HTTP, Then won is false with FAIL text and lessons; cross-site and unmounted calls are refused.
    const { routes } = makeStack()
    const start = await callRoute(routes, PREFIX + '/squad/formations/start', 'POST', {
      formation: 'pincer',
      task: 'Failing run',
      cwd: ws,
      confirmBriefing: false,
      objectives: [{ command: nodeScript('red.mjs') }],
      candidates: [
        { target: 'harness:claude', name: 'Claude', harness: 'claude', adapter: 'claude' },
        { target: 'harness:codex', name: 'Codex', harness: 'codex', adapter: 'codex' },
      ],
    })
    const operation = start.body.operation as { id: string }
    const debrief = await callRoute(routes, PREFIX + '/squad/formations/debrief', 'POST', { operationId: operation.id, signoff: true })
    expect(debrief.status).toBe(200)
    expect(debrief.body.won).toBe(false)
    expect(debrief.body.text).toContain('FAIL')
    expect(debrief.body.lessonsAdded).toHaveLength(1)

    const crossSite = await callRoute(routes, PREFIX + '/squad/formations/start', 'POST', { formation: 'cover', task: 'x' }, { 'sec-fetch-site': 'cross-site' })
    expect(crossSite.status).toBe(403)
    expect(crossSite.body.code).toBe('forbidden')

    const withoutFormation = makeStack(false)
    const unavail = await callRoute(withoutFormation.routes, PREFIX + '/squad/formations', 'GET')
    expect(unavail.status).toBe(503)
    expect(unavail.body.code).toBe('formation-unavailable')
  })

  it('operator route table registers all 37 frozen contract paths in order', () => {
    // Given makeAgentsRoutes with and without formation host, When mapping paths, Then both match the frozen list of 37.
    const { routes } = makeStack()
    const bare = makeAgentsRoutes(services[0] as AgentsHostService)
    expect(routes.map(route => route.path)).toEqual([...DSH_AGENTS_ROUTE_PATHS])
    expect(bare.map(route => route.path)).toEqual([...DSH_AGENTS_ROUTE_PATHS])
    expect(DSH_AGENTS_ROUTE_PATHS).toHaveLength(37)
  })
})

describe('formation model tools', () => {
  it('operator squad formation tools work end to end and refuse cleanly when host face is absent', async () => {
    // Given buildAgentsTools with and without formation host, When calling the four tools, Then absent face refuses by name and present face executes.
    const { host, formationService } = makeStack()
    const bareTools = buildAgentsTools(host as never)
    for (const name of ['squad_formation_plan', 'squad_formation_status', 'squad_formation_step', 'squad_formation_debrief']) {
      const tool = bareTools.find(candidate => candidate.name === name)
      expect(tool !== undefined).toBe(true)
      const result = await tool?.execute(name === 'squad_formation_plan' ? { formation: 'cover', task: 'x' } : { operationId: 'op' }, {} as never) as Record<string, unknown>
      expect(result.ok).toBe(false)
      expect(result.code).toBe('formation-unavailable')
    }

    const tools = buildAgentsTools(host as never, undefined, formationService)
    const invoke = async (name: string, args: Record<string, unknown>, exec: Record<string, unknown> = {}) => {
      const tool = tools.find(candidate => candidate.name === name) as ToolDefinition
      return await tool.execute(args, exec as never) as Record<string, unknown>
    }

    const invalid = await invoke('squad_formation_plan', { formation: 'bad', task: 'x' })
    expect(invalid).toMatchObject({ ok: false, code: 'invalid-request' })

    const plan = await invoke('squad_formation_plan', {
      formation: 'relay',
      task: 'Tool driven formation',
      cwd: ws,
      confirmBriefing: false,
      objectives: [{ command: nodeScript('green.mjs') }],
      candidates: [
        { target: 'harness:claude', name: 'Claude', harness: 'claude', adapter: 'claude' },
        { target: 'harness:codex', name: 'Codex', harness: 'codex', adapter: 'codex' },
      ],
    }, { agent: { id: 'caller-session-42' } })
    expect(plan.ok).toBe(true)
    const op = plan.operation as { id: string; leadSessionId?: string }
    expect(op.leadSessionId).toBe('caller-session-42')

    const next = await invoke('squad_formation_step', { operationId: op.id, action: 'next' })
    expect(next.ok).toBe(true)
    expect((next.dispatchable as Array<{ slotKey: string }>)[0]?.slotKey).toBe('engineer-1')

    const status = await invoke('squad_formation_status', { operationId: op.id })
    expect(status.ok).toBe(true)

    const list = await invoke('squad_formation_status', {})
    expect(list.ok).toBe(true)
    expect((list.presets as unknown[]).length).toBe(4)
  })
})

describe('formation PBT guards', () => {
  it('operator default reviewer heterogeneity and formation step invariants hold across seeded candidate pools', () => {
    // Given seeded random candidate pools across runtimes, adapters and model pins, When planning each formation, Then heterogeneity flag matches oracle and steps match the play invariants.
    const arbPool: Arbitrary<{ candidates: FormationCandidate[]; formation: string }> = {
      generate(rng: Prng) {
        const count = rng.int(1, 12)
        const adapters = ['claude', 'codex', 'antigravity'] as const
        const models = ['deepseek/deepseek-chat', 'anthropic/claude-x', 'openai/gpt-y'] as const
        const candidates: FormationCandidate[] = Array.from({ length: count }, (_, index) => {
          if (rng.bool()) {
            const adapter = rng.pick(adapters)
            return { target: 'harness:h' + String(index), name: 'H' + String(index), runtime: 'harness' as const, harness: 'h' + String(index), adapter }
          }
          return {
            target: 'm' + String(index),
            name: 'M' + String(index),
            runtime: 'dsh' as const,
            ...(rng.bool() ? { model: rng.pick(models) } : {}),
          }
        })
        return { candidates, formation: rng.pick(SQUAD_FORMATIONS) }
      },
    };
    const report = forAll(arbPool, ({ candidates, formation }) => {
      const planned = planFormation({ formation, candidates, task: 'Property task' })
      if (!('value' in planned)) return false
      const plan = planned.value
      const firstEngSlot = plan.slots.find(slot => slot.role === 'engineer')
      if (firstEngSlot === undefined) return false
      const pseudoEng = candidates.find(candidate => candidate.target === firstEngSlot.target)
      if (pseudoEng === undefined) return false
      const anyDifferent = candidates.some(candidate => !sameFormationAgent(candidate, pseudoEng))
      if (plan.reviewerHeterogeneous !== anyDifferent) return false
      const reviewer = plan.slots.find(slot => slot.role === 'reviewer')
      if (reviewer === undefined) return false

      if (formation === 'cover' || formation === 'relay') {
        return plan.steps.length === plan.slots.filter(slot => slot.role === 'engineer').length * 2
          && plan.steps.every((step, index) => {
            const expectedKind = index % 2 === 0 ? 'work' : 'review'
            return step.kind === expectedKind && step.parallel === false && step.tasks.length === 1
          })
      }
      if (formation === 'pincer') {
        return plan.steps.length === 2 && plan.steps[0]?.parallel === true && plan.steps[1]?.kind === 'review'
      }
      return plan.steps.length === 2 && plan.steps[0]?.parallel === true && plan.steps[0]?.tasks.every(task => task.what === 'Property task') === true
    }, { seed: 0x52f0a11, runs: 200 });
    expect(report.passed).toBe(200);
  });

  it('member random machine sequences never bypass briefing, pause or step ordering gates', () => {
    // Given seeded random claim and report actions on a cover machine, When applying them, Then no claim ever succeeds in briefing for non-scout or while paused, and currentStepIndex never regresses.
    const slots: FormationCandidate[] = [
      { target: 'a', name: 'A', runtime: 'dsh' },
      { target: 'b', name: 'B', runtime: 'harness', harness: 'codex', adapter: 'codex' },
    ]
    const planned = planFormation({ formation: 'cover', candidates: slots, task: 'Machine PBT' })
    if (!('value' in planned)) throw new Error('plan failed')
    const { steps } = planned.value
    const planSlots = planned.value.slots

    const arbScript: Arbitrary<Array<{ kind: 'go' | 'pause' | 'claim' | 'report'; slotKey: string; ok: boolean }>> = {
      generate(rng: Prng, size: number) {
        const len = rng.int(5, Math.min(30, size + 5))
        const keys = ['engineer-1', 'reviewer', 'engineer-2']
        return Array.from({ length: len }, () => ({
          kind: rng.pick(['go', 'pause', 'claim', 'report'] as const),
          slotKey: rng.pick(keys),
          ok: rng.bool(0.7),
        }))
      },
    }

    const report = forAll(arbScript, (script) => {
      let state: FormationMachineSnapshot = createMachineSnapshot('briefing')
      let prevStep = state.currentStepIndex
      for (const stepOp of script) {
        if (stepOp.kind === 'go') {
          state = applyBriefingGo(state)
        } else if (stepOp.kind === 'pause') {
          state = applyPause(state, !state.paused, 'budget')
        } else if (stepOp.kind === 'claim') {
          const result = claimDispatch(state, steps, planSlots, [stepOp.slotKey], { maxRework: 2, task: 'Machine PBT' })
          if ('value' in result) {
            if (state.paused) return false
            if (state.phase === 'briefing' && stepOp.slotKey !== 'scout') return false
            if (state.phase === 'briefing' && planSlots.every(s => s.role !== 'scout')) return false
            state = result.value.state
          }
        } else {
          const suffix = ':' + stepOp.slotKey
          const key = Object.keys(state.tasks).find(candidate => candidate.endsWith(suffix) && state.tasks[candidate]?.status === 'started')
          if (key === undefined) continue
          const res = reportTasks(state, steps, planSlots, [{ slotKey: stepOp.slotKey, ok: stepOp.ok }], 2)
          if ('value' in res) state = res.value.state
        }
        if (state.currentStepIndex < prevStep) return false
        prevStep = state.currentStepIndex
      }
      return true
    }, { seed: 0x52f0b22, runs: 200 })
    expect(report.passed).toBe(200)
  })
})
