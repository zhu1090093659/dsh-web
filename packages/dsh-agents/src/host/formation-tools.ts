import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { isAgentsError } from '../core/errors.ts'
import { listFormationPresets, type FormationPreset } from '../core/formation.ts'
import {
  gateFormationDebriefBody,
  gateFormationReadBody,
  gateFormationStartBody,
  gateFormationStepBody,
} from '../core/formation-record.ts'
import type { FormationOperationView, FormationStartInput, FormationStepBody } from '../core/formation-record.ts'
import type { FormationDebriefResult, FormationStartResult, FormationStepResult } from './formation-service.ts'

export interface FormationToolHost {
  listPresets(): readonly FormationPreset[]
  listViews(): readonly FormationOperationView[]
  getView(operationId: string): FormationOperationView
  start(input: FormationStartInput, context?: { readonly leadSessionId?: string }): FormationStartResult
  step(input: FormationStepBody, context?: { readonly callerSessionId?: string }): FormationStepResult
  debrief(input: { operationId: string; signoff?: boolean }, context?: { readonly callerSessionId?: string }): Promise<FormationDebriefResult>
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

function renderJson(_args: unknown, value: unknown): [{ type: 'text'; text: string }] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

function json(value: unknown): Json {
  return value as Json
}

function refused(code: string, message: string): Json {
  return json({ ok: false, code, message })
}

function refusalOf(error: unknown): Json {
  if (isAgentsError(error)) return refused(error.code, error.message)
  throw error
}

function hostOrUndefined(host: FormationToolHost | undefined): FormationToolHost | undefined {
  return host
}

function callerSessionOf(exec: unknown): string | undefined {
  if (exec === null || typeof exec !== 'object') return undefined
  const id = (exec as { agent?: { id?: unknown } }).agent?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

const OBJECTIVE_ITEMS_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    command: { type: 'string' as const, required: true, description: 'Test command executed inside the workspace by the Host at debrief.' },
    dir: { type: 'string' as const, description: 'Relative directory inside the workspace root; absolute paths and .. are refused.' },
  },
}

function buildFormationPlanTool(host: FormationToolHost | undefined): ToolDefinition {
  return defineTool({
    name: 'squad_formation_plan',
    host: 'independent',
    description: 'Create a squad formation operation with one of four presets: relay (one engineer at a time, checked before the next starts), pincer (partition by disjoint areas in parallel, whole review at end), race (same task to parallel attempts each in its own git worktree, reviewer picks best), cover (one step then reviewer check, never two unchecked steps). The default reviewer uses a different agent from the first engineer when candidates offer another agent. By default confirmBriefing is true: the Host opens a Unified Ask to the human user and engineers stay blocked until the user answers. Only the Host debrief runs the test objectives that decide a win. Requires exec.agent when starting from a session unless cwd is given.',
    parameters: {
      squadId: { type: 'string', description: 'Optional squad (team) id or name whose members form the candidate roster. Pass squadId or candidates.' },
      formation: { type: 'string', required: true, description: 'One of relay, pincer, race, cover.' },
      task: { type: 'string', required: true, description: 'Concrete task / goal for this formation operation.' },
      candidates: {
        type: 'array',
        description: 'Explicit candidate members or harnesses; alternative to squadId.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            target: { type: 'string', required: true, description: 'Target string for agents_delegate (member handle or harness:<id>).' },
            name: { type: 'string', description: 'Display name; defaults to target.' },
            runtime: { type: 'string', description: 'dsh or harness; inferred from harness when omitted.' },
            harness: { type: 'string', description: 'Harness profile id when runtime is harness.' },
            adapter: { type: 'string', description: 'Harness adapter kind such as claude or codex, used for reviewer heterogeneity.' },
            preset: { type: 'string', description: 'DSH agent preset id.' },
            model: { type: 'string', description: 'Model route pin.' },
            area: { type: 'string', description: 'Default area/directory for pincer.' },
            brief: { type: 'string', description: 'Optional brief summary.' },
          },
        },
      },
      engineerTargets: { type: 'array', description: 'Specific candidate targets to assign as engineers in order (repeats allowed for multiple race attempts).', items: { type: 'string' } },
      engineerCount: { type: 'number', description: 'Number of engineer slots between 1 and 8 when engineerTargets is omitted (e.g. 3 race attempts).' },
      reviewerTarget: { type: 'string', description: 'Explicit reviewer target; omit to choose a heterogeneous reviewer automatically.' },
      scoutTarget: { type: 'string', description: 'Optional read-only scout target allowed to start during briefing.' },
      areas: { type: 'array', description: 'Distinct area directories for pincer partition; defaults to distinct objective dirs.', items: { type: 'string' } },
      objectives: {
        type: 'array',
        description: 'Test objectives that decide the win (strings or { command, dir? }); only real green runs pass them.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            command: { type: 'string', required: true },
            dir: { type: 'string' },
          },
        },
      },
      cwd: { type: 'string', description: 'Workspace root directory for objectives; defaults to squad workspace or the Lead session directory.' },
      budgetCny: { type: 'number', description: 'Optional CNY spend cap measured from dsh-usage; exceeding it pauses the operation and asks the user.' },
      budgetTokens: { type: 'number', description: 'Optional token spend cap measured from dsh-usage; exceeding it pauses and asks the user.' },
      confirmBriefing: { type: 'boolean', description: 'Default true: a human Unified Ask must approve the briefing before engineers start. Pass false only when explicitly waiving confirmation.' },
      maxRework: { type: 'number', description: 'Max reworks per failed slot before the Lead must ask the user (default 3, 0..10).' },
      timeoutMs: { type: 'number', description: 'Per-objective command timeout in milliseconds (1000..600000, default 120000).' },
      skills: {
        type: 'array',
        description: 'Extra private skills stored in the dsh-agents private skill directory and scoped only to this Lead agent, never into shared skill folders.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true, description: 'Lowercase kebab-case skill name.' },
            description: { type: 'string', description: 'One-line routing description.' },
            content: { type: 'string', required: true, description: 'Markdown body of the skill.' },
          },
        },
      },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args, exec) {
      const face = hostOrUndefined(host)
      if (face === undefined) return refused('formation-unavailable', 'the formation service is not mounted on this Host')
      const body = gateFormationStartBody(args)
      if ('reason' in body) return refused('invalid-request', body.reason)
      try {
        const caller = callerSessionOf(exec)
        const result = face.start(body.value, caller === undefined ? {} : { leadSessionId: caller })
        return json({ ok: true, ...result })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}

function buildFormationStatusTool(host: FormationToolHost | undefined): ToolDefinition {
  return defineTool({
    name: 'squad_formation_status',
    host: 'independent',
    description: 'Read formation operation state: phase (briefing/battle/won/lost/ended), pause and budget spend from dsh-usage, current step, slot progress and reworks, lessons, debrief history, briefing/budget ask ids, and private skill names. Omit operationId to list presets and up to 50 recent operations.',
    parameters: {
      operationId: { type: 'string', description: 'Operation id from squad_formation_plan. Omit to list operations and presets.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args) {
      const face = hostOrUndefined(host)
      if (face === undefined) return refused('formation-unavailable', 'the formation service is not mounted on this Host')
      try {
        if (args.operationId === undefined) {
          return json({ ok: true, presets: listFormationPresets(), operations: face.listViews() })
        }
        const body = gateFormationReadBody({ operationId: args.operationId })
        if ('reason' in body) return refused('invalid-request', body.reason)
        return json({ ok: true, operation: face.getView(body.value.operationId) })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}

function buildFormationStepTool(host: FormationToolHost | undefined): ToolDefinition {
  return defineTool({
    name: 'squad_formation_step',
    host: 'independent',
    description: 'Gate and advance one formation operation on the Host. action next: list currently allowed slots without changing state. action start: atomically claim slotKeys allowed by the formation play, briefing confirmation and budget pause; returns exact prompt/target/name/worktree items to launch with agents_delegate. action report: report finished slots with reports [{ slotKey, ok, summary }] and record rework lessons; advances step only when all its tasks are done and stops retry loops after maxRework. action lesson: record a lesson text carried into future briefings (optional target). action pause/resume/end: operator lifecycle controls; resume never overrides an over-limit budget pause (only the user Unified Ask raises budget).',
    parameters: {
      operationId: { type: 'string', required: true, description: 'Operation id.' },
      action: { type: 'string', description: 'One of next (default), start, report, lesson, pause, resume, end.' },
      slotKeys: { type: 'array', description: 'Slot keys to claim for action start, e.g. ["engineer-1", "engineer-2"].', items: { type: 'string' } },
      reports: {
        type: 'array',
        description: 'Finished task reports for action report.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            slotKey: { type: 'string', required: true },
            ok: { type: 'boolean', required: true },
            summary: { type: 'string' },
            stepIndex: { type: 'number', description: 'Optional explicit step index (-1 for scout briefing task) when a reviewer has several started tasks.' },
          },
        },
      },
      text: { type: 'string', description: 'Lesson text for action lesson or reason note for action end (max 500 chars).' },
      target: { type: 'string', description: 'Optional member/target this lesson belongs to.' },
      lost: { type: 'boolean', description: 'With action end, close as lost instead of ended-by-hand.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args, exec) {
      const face = hostOrUndefined(host)
      if (face === undefined) return refused('formation-unavailable', 'the formation service is not mounted on this Host')
      const body = gateFormationStepBody(args)
      if ('reason' in body) return refused('invalid-request', body.reason)
      try {
        const caller = callerSessionOf(exec)
        return json({ ok: true, ...face.step(body.value, caller === undefined ? {} : { callerSessionId: caller }) })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}

function buildFormationDebriefTool(host: FormationToolHost | undefined): ToolDefinition {
  return defineTool({
    name: 'squad_formation_debrief',
    host: 'independent',
    description: 'Run the operation test objectives for real on the Host inside the workspace (relative objective dirs only, checked for traversal and symlink escape before anything runs). The operation is won ONLY when all objectives exit 0 — reviewer signoff is never a substitute for green objectives when objectives are set; with zero objectives it wins only with signoff: true. Any failure keeps the operation active, returns failure output tails, and records lessons into this and future briefings for rework.',
    parameters: {
      operationId: { type: 'string', required: true, description: 'Operation id.' },
      signoff: { type: 'boolean', description: 'Reviewer signoff; only sufficient when the operation has no test objectives.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args, exec) {
      const face = hostOrUndefined(host)
      if (face === undefined) return refused('formation-unavailable', 'the formation service is not mounted on this Host')
      const body = gateFormationDebriefBody(args)
      if ('reason' in body) return refused('invalid-request', body.reason)
      try {
        const caller = callerSessionOf(exec)
        const result = await face.debrief(body.value, caller === undefined ? {} : { callerSessionId: caller })
        return json({ ok: true, ...result })
      } catch (error) {
        return refusalOf(error)
      }
    },
  })
}

export function buildFormationTools(host?: FormationToolHost): ToolDefinition[] {
  return [
    buildFormationPlanTool(host),
    buildFormationStatusTool(host),
    buildFormationStepTool(host),
    buildFormationDebriefTool(host),
  ]
}