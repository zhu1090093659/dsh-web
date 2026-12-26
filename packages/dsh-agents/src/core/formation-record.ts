import {
  DEFAULT_FORMATION_MAX_REWORK,
  FORMATION_BUDGET_CNY_MAX,
  FORMATION_BUDGET_TOKENS_MAX,
  FORMATION_DEFAULT_TIMEOUT_MS,
  FORMATION_GOAL_MAX_LENGTH,
  FORMATION_MAX_REWORK_LIMIT,
  FORMATION_MAX_TIMEOUT_MS,
  FORMATION_MIN_TIMEOUT_MS,
  LESSON_TEXT_MAX,
  MAX_LESSONS_PER_OPERATION,
  gateSquadObjectives,
  isSquadFormation,
  type FormationCandidate,
  type FormationLesson,
  type FormationPlan,
  type SquadFormation,
  type SquadObjective,
} from './formation.ts'
import { gatePrivateSkillDrafts, isPrivateSkillName, type FormationSkillSpec } from './private-skill.ts'
import type { FormationPhase, FormationTaskProgress } from './formation-machine.ts'

export const FORMATION_STORE_SCHEMA_VERSION = 1 as const
export const MAX_DEBRIEF_RECORDS = 10
const PERSISTED_TAIL_MAX = 2_000
const SUMMARY_MAX = 600
const CWD_MAX = 1_024
const MAX_CANDIDATES_INPUT = 64

export interface FormationDebriefRecord {
  readonly at: number
  readonly won: boolean
  readonly text: string
  readonly runs: ReadonlyArray<{
    readonly command: string
    readonly dir?: string
    readonly ok: boolean
    readonly exitCode: number | null
    readonly timedOut: boolean
    readonly durationMs: number
    readonly tail: string
  }>
}

export interface FormationOperation {
  readonly id: string
  readonly squadId?: string
  readonly squadName: string
  readonly formation: SquadFormation
  readonly task: string
  readonly workspaceRoot: string
  readonly leadSessionId?: string
  readonly plan: FormationPlan
  readonly objectives: readonly SquadObjective[]
  readonly budgetCny?: number
  readonly budgetTokens?: number
  readonly maxRework: number
  readonly timeoutMs: number
  readonly confirmBriefing: boolean
  readonly phase: FormationPhase
  readonly paused: boolean
  readonly pauseReason?: 'budget' | 'user'
  readonly currentStepIndex: number
  readonly tasks: Record<string, FormationTaskProgress>
  readonly reworks: Record<string, number>
  readonly lessons: readonly FormationLesson[]
  readonly debriefs: readonly FormationDebriefRecord[]
  readonly skills: readonly FormationSkillSpec[]
  readonly briefingAskId?: string
  readonly budgetAskId?: string
  readonly budgetRaiseCount: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly briefingConfirmedAt?: number
  readonly finishedAt?: number
}

export interface FormationOperationView {
  readonly id: string
  readonly squadId?: string
  readonly squadName: string
  readonly formation: SquadFormation
  readonly task: string
  readonly workspaceRoot: string
  readonly leadSessionId?: string
  readonly plan: FormationPlan
  readonly objectives: readonly SquadObjective[]
  readonly budgetCny?: number
  readonly budgetTokens?: number
  readonly budgetSpentCny?: number
  readonly budgetSpentTokens?: number
  readonly budgetUnmeasurable: boolean
  readonly budgetRaiseCount: number
  readonly maxRework: number
  readonly timeoutMs: number
  readonly confirmBriefing: boolean
  readonly phase: FormationPhase
  readonly paused: boolean
  readonly pauseReason?: 'budget' | 'user'
  readonly currentStepIndex: number
  readonly tasks: Record<string, FormationTaskProgress>
  readonly reworks: Record<string, number>
  readonly lessons: readonly FormationLesson[]
  readonly debriefs: readonly FormationDebriefRecord[]
  readonly privateSkills: readonly string[]
  readonly briefingAskId?: string
  readonly budgetAskId?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly briefingConfirmedAt?: number
  readonly finishedAt?: number
}

export interface FormationStartInput {
  readonly squadId?: string
  readonly squadName?: string
  readonly leadSessionId?: string
  readonly formation: SquadFormation
  readonly task: string
  readonly candidates?: FormationCandidate[]
  readonly engineerTargets?: string[]
  readonly engineerCount?: number
  readonly reviewerTarget?: string
  readonly scoutTarget?: string
  readonly areas?: string[]
  readonly objectives: SquadObjective[]
  readonly cwd?: string
  readonly budgetCny?: number
  readonly budgetTokens?: number
  readonly confirmBriefing: boolean
  readonly maxRework: number
  readonly timeoutMs: number
  readonly skills: FormationSkillSpec[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function unknownKeys(row: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  for (const key of Object.keys(row)) {
    if (!allowed.includes(key)) return 'unknown field ' + key
  }
  return undefined
}

function optionalText(value: unknown, max: number): string | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (trimmed.length > max || trimmed.includes('\u0000')) return null
  return trimmed
}

function stringArray(value: unknown, maxItems: number, maxLen: number): { value?: string[]; reason?: string } {
  if (!Array.isArray(value) || value.length > maxItems) return { reason: 'expected an array of at most ' + String(maxItems) + ' strings' }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '' || item.trim().length > maxLen) {
      return { reason: 'array entries must be non-blank strings of at most ' + String(maxLen) + ' characters' }
    }
    out.push(item.trim())
  }
  return { value: out }
}

function gateCandidates(value: unknown): { value?: FormationCandidate[]; reason?: string } {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CANDIDATES_INPUT) {
    return { reason: 'candidates must be a non-empty array of at most ' + String(MAX_CANDIDATES_INPUT) + ' items' }
  }
  const out: FormationCandidate[] = []
  for (const item of value) {
    if (!isRecord(item)) return { reason: 'each candidate must be an object' }
    const unknown = unknownKeys(item, ['target', 'name', 'runtime', 'harness', 'adapter', 'preset', 'model', 'area', 'brief'])
    if (unknown !== undefined) return { reason: 'candidate ' + unknown }
    const target = optionalText(item.target, 200)
    if (typeof target !== 'string') return { reason: 'candidate target must be non-blank text of at most 200 characters' }
    const name = optionalText(item.name, 120)
    if (name === null) return { reason: 'candidate name is invalid' }
    const harness = optionalText(item.harness, 48)
    const adapter = optionalText(item.adapter, 64)
    const preset = optionalText(item.preset, 200)
    const model = optionalText(item.model, 200)
    const area = optionalText(item.area, 200)
    const brief = optionalText(item.brief, 4_000)
    if (harness === null || adapter === null || preset === null || model === null || area === null || brief === null) {
      return { reason: 'candidate optional text field is invalid or too long' }
    }
    const runtime = item.runtime === undefined ? (harness !== undefined ? 'harness' : 'dsh') : item.runtime
    if (runtime !== 'dsh' && runtime !== 'harness') return { reason: 'candidate runtime must be dsh or harness' }
    if (runtime === 'harness' && harness === undefined) return { reason: 'harness candidate ' + target + ' needs a harness profile id' }
    out.push({
      target,
      name: name ?? target,
      runtime,
      ...(harness === undefined ? {} : { harness }),
      ...(adapter === undefined ? {} : { adapter }),
      ...(preset === undefined ? {} : { preset }),
      ...(model === undefined ? {} : { model }),
      ...(area === undefined ? {} : { area }),
      ...(brief === undefined ? {} : { brief }),
    })
  }
  return { value: out }
}

export function gateObjectiveListFlex(value: unknown): { value: SquadObjective[] } | { reason: string } {
  if (value === undefined) return { value: [] }
  if (!Array.isArray(value)) return { reason: 'objectives must be an array of command strings or { command, dir? } objects' }
  const mapped: unknown[] = value.map(item => (typeof item === 'string' ? { command: item } : item))
  return gateSquadObjectives(mapped)
}

export function gateFormationStartBody(value: unknown): { value: FormationStartInput } | { reason: string } {
  if (!isRecord(value)) return { reason: 'request body must be an object' }
  const unknown = unknownKeys(value, [
    'squadId', 'squadName', 'leadSessionId', 'formation', 'task', 'goal', 'candidates', 'engineerTargets', 'engineerCount',
    'reviewerTarget', 'scoutTarget', 'areas', 'objectives', 'cwd', 'budgetCny', 'budgetTokens',
    'confirmBriefing', 'maxRework', 'timeoutMs', 'skills',
  ])
  if (unknown !== undefined) return { reason: 'start body has ' + unknown }
  if (!isSquadFormation(value.formation)) return { reason: 'formation must be relay, pincer, race or cover' }
  const rawTask = value.task !== undefined ? value.task : value.goal
  const task = optionalText(rawTask, FORMATION_GOAL_MAX_LENGTH)
  if (typeof task !== 'string') return { reason: 'task must be non-blank text of at most ' + String(FORMATION_GOAL_MAX_LENGTH) + ' characters' }
  const squadId = optionalText(value.squadId, 200)
  const squadName = optionalText(value.squadName, 120)
  const leadSessionId = optionalText(value.leadSessionId, 128)
  const reviewerTarget = optionalText(value.reviewerTarget, 200)
  const scoutTarget = optionalText(value.scoutTarget, 200)
  const cwd = optionalText(value.cwd, CWD_MAX)
  if (squadId === null || squadName === null || leadSessionId === null || reviewerTarget === null || scoutTarget === null || cwd === null) {
    return { reason: 'a text field is invalid, blank-only over length, or contains NUL' }
  }

  let candidates: { value?: FormationCandidate[]; reason?: string } = {}
  if (value.candidates !== undefined) candidates = gateCandidates(value.candidates)
  if (candidates.reason !== undefined) return { reason: candidates.reason }

  let engineerTargets: { value?: string[]; reason?: string } = {}
  if (value.engineerTargets !== undefined) {
    engineerTargets = stringArray(value.engineerTargets, 8, 200)
    if (engineerTargets.value !== undefined && engineerTargets.value.length === 0) return { reason: 'engineerTargets must not be empty when given' }
  }
  if (engineerTargets.reason !== undefined) return { reason: engineerTargets.reason }

  if (value.engineerCount !== undefined && (!Number.isInteger(value.engineerCount) || (value.engineerCount as number) < 1 || (value.engineerCount as number) > 8)) {
    return { reason: 'engineerCount must be a whole number between 1 and 8' }
  }

  let areas: { value?: string[]; reason?: string } = {}
  if (value.areas !== undefined) areas = stringArray(value.areas, 16, 200)
  if (areas.reason !== undefined) return { reason: areas.reason }

  const objectives = gateObjectiveListFlex(value.objectives)
  if ('reason' in objectives) return objectives

  const budgetCny = value.budgetCny
  if (budgetCny !== undefined && (typeof budgetCny !== 'number' || !Number.isFinite(budgetCny) || budgetCny <= 0 || budgetCny > FORMATION_BUDGET_CNY_MAX)) {
    return { reason: 'budgetCny must be a positive number of at most ' + String(FORMATION_BUDGET_CNY_MAX) }
  }
  const budgetTokens = value.budgetTokens
  if (budgetTokens !== undefined && (!Number.isInteger(budgetTokens) || (budgetTokens as number) <= 0 || (budgetTokens as number) > FORMATION_BUDGET_TOKENS_MAX)) {
    return { reason: 'budgetTokens must be a positive integer within budget limits' }
  }
  if (value.confirmBriefing !== undefined && typeof value.confirmBriefing !== 'boolean') return { reason: 'confirmBriefing must be a boolean' }
  if (value.maxRework !== undefined && (!Number.isInteger(value.maxRework) || (value.maxRework as number) < 0 || (value.maxRework as number) > FORMATION_MAX_REWORK_LIMIT)) {
    return { reason: 'maxRework must be an integer between 0 and ' + String(FORMATION_MAX_REWORK_LIMIT) }
  }
  if (value.timeoutMs !== undefined && (!Number.isInteger(value.timeoutMs) || (value.timeoutMs as number) < FORMATION_MIN_TIMEOUT_MS || (value.timeoutMs as number) > FORMATION_MAX_TIMEOUT_MS)) {
    return { reason: 'timeoutMs must be an integer between ' + String(FORMATION_MIN_TIMEOUT_MS) + ' and ' + String(FORMATION_MAX_TIMEOUT_MS) }
  }

  const skillGate = gatePrivateSkillDrafts(value.skills)
  if ('reason' in skillGate) return skillGate

  return {
    value: {
      ...(squadId === undefined ? {} : { squadId }),
      ...(squadName === undefined ? {} : { squadName }),
      ...(leadSessionId === undefined ? {} : { leadSessionId }),
      formation: value.formation,
      task,
      ...(candidates.value === undefined ? {} : { candidates: candidates.value }),
      ...(engineerTargets.value === undefined ? {} : { engineerTargets: engineerTargets.value }),
      ...(value.engineerCount === undefined ? {} : { engineerCount: value.engineerCount as number }),
      ...(reviewerTarget === undefined ? {} : { reviewerTarget }),
      ...(scoutTarget === undefined ? {} : { scoutTarget }),
      ...(areas.value === undefined ? {} : { areas: areas.value }),
      objectives: objectives.value,
      ...(cwd === undefined ? {} : { cwd }),
      ...(value.budgetCny === undefined ? {} : { budgetCny: value.budgetCny as number }),
      ...(value.budgetTokens === undefined ? {} : { budgetTokens: value.budgetTokens as number }),
      confirmBriefing: value.confirmBriefing !== false,
      maxRework: value.maxRework === undefined ? DEFAULT_FORMATION_MAX_REWORK : (value.maxRework as number),
      timeoutMs: value.timeoutMs === undefined ? FORMATION_DEFAULT_TIMEOUT_MS : (value.timeoutMs as number),
      skills: skillGate.value,
    },
  }
}

export type FormationStepAction = 'next' | 'start' | 'report' | 'lesson' | 'pause' | 'resume' | 'end'
const STEP_ACTIONS: readonly FormationStepAction[] = ['next', 'start', 'report', 'lesson', 'pause', 'resume', 'end']

export interface FormationStepBody {
  readonly operationId: string
  readonly action: FormationStepAction
  readonly slotKeys?: string[]
  readonly reports?: Array<{ slotKey: string; ok: boolean; summary?: string; stepIndex?: number }>
  readonly text?: string
  readonly target?: string
  readonly lost?: boolean
}

export function gateFormationStepBody(value: unknown): { value: FormationStepBody } | { reason: string } {
  if (!isRecord(value)) return { reason: 'step body must be an object' }
  const unknown = unknownKeys(value, ['operationId', 'action', 'slotKeys', 'reports', 'text', 'target', 'lost'])
  if (unknown !== undefined) return { reason: 'step body has ' + unknown }
  const operationId = optionalText(value.operationId, 128)
  if (typeof operationId !== 'string') return { reason: 'operationId must be a non-blank id' }
  const action = value.action === undefined ? 'next' : value.action
  if (typeof action !== 'string' || !STEP_ACTIONS.includes(action as FormationStepAction)) {
    return { reason: 'action must be one of ' + STEP_ACTIONS.join(', ') }
  }
  let slotKeys: { value?: string[]; reason?: string } = {}
  if (value.slotKeys !== undefined) slotKeys = stringArray(value.slotKeys, 32, 64)
  if (slotKeys.reason !== undefined) return { reason: slotKeys.reason }

  let reports: Array<{ slotKey: string; ok: boolean; summary?: string; stepIndex?: number }> | undefined
  if (value.reports !== undefined) {
    if (!Array.isArray(value.reports) || value.reports.length === 0 || value.reports.length > 64) {
      return { reason: 'reports must be a non-empty array of at most 64 entries' }
    }
    reports = []
    for (const item of value.reports) {
      if (!isRecord(item) || unknownKeys(item, ['slotKey', 'ok', 'summary', 'stepIndex']) !== undefined) return { reason: 'each report needs slotKey, ok and optional summary/stepIndex' }
      const slotKey = optionalText(item.slotKey, 64)
      if (typeof slotKey !== 'string' || typeof item.ok !== 'boolean') return { reason: 'report slotKey must be non-blank and ok must be boolean' }
      if (item.summary !== undefined && (typeof item.summary !== 'string' || item.summary.length > SUMMARY_MAX * 4)) return { reason: 'report summary is too long' }
      if (item.stepIndex !== undefined && (!Number.isInteger(item.stepIndex) || (item.stepIndex as number) < -1 || (item.stepIndex as number) > 64)) {
        return { reason: 'report stepIndex must be a whole number >= -1' }
      }
      reports.push({
        slotKey,
        ok: item.ok,
        ...(typeof item.summary === 'string' && item.summary.trim() !== '' ? { summary: item.summary.trim().slice(0, SUMMARY_MAX) } : {}),
        ...(item.stepIndex === undefined ? {} : { stepIndex: item.stepIndex as number }),
      })
    }
  }
  if (value.text !== undefined && (typeof value.text !== 'string' || value.text.trim() === '' || value.text.length > LESSON_TEXT_MAX)) {
    return { reason: 'text must be non-blank text of at most ' + String(LESSON_TEXT_MAX) + ' characters' }
  }
  const target = optionalText(value.target, 200)
  if (target === null) return { reason: 'target is invalid' }
  if (value.lost !== undefined && typeof value.lost !== 'boolean') return { reason: 'lost must be a boolean' }
  if (action === 'start' && slotKeys.value === undefined) return { reason: 'action start requires slotKeys' }
  if (action === 'report' && reports === undefined) return { reason: 'action report requires reports' }
  if (action === 'lesson' && typeof value.text !== 'string') return { reason: 'action lesson requires non-blank text' }

  return {
    value: {
      operationId,
      action: action as FormationStepAction,
      ...(slotKeys.value === undefined ? {} : { slotKeys: slotKeys.value }),
      ...(reports === undefined ? {} : { reports }),
      ...(typeof value.text === 'string' ? { text: value.text.trim() } : {}),
      ...(target === undefined ? {} : { target }),
      ...(value.lost === undefined ? {} : { lost: value.lost as boolean }),
    },
  }
}

export function gateFormationDebriefBody(value: unknown): { value: { operationId: string; signoff?: boolean } } | { reason: string } {
  if (!isRecord(value)) return { reason: 'debrief body must be an object' }
  const unknown = unknownKeys(value, ['operationId', 'signoff'])
  if (unknown !== undefined) return { reason: 'debrief body has ' + unknown }
  const operationId = optionalText(value.operationId, 128)
  if (typeof operationId !== 'string') return { reason: 'operationId must be a non-blank id' }
  if (value.signoff !== undefined && typeof value.signoff !== 'boolean') return { reason: 'signoff must be a boolean' }
  return { value: { operationId, ...(value.signoff === undefined ? {} : { signoff: value.signoff as boolean }) } }
}

export function gateFormationReadBody(value: unknown): { value: { operationId: string } } | { reason: string } {
  if (!isRecord(value)) return { reason: 'read body must be an object' }
  const unknown = unknownKeys(value, ['operationId'])
  if (unknown !== undefined) return { reason: 'read body has ' + unknown }
  const operationId = optionalText(value.operationId, 128)
  if (typeof operationId !== 'string') return { reason: 'operationId must be a non-blank id' }
  return { value: { operationId } }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function readStoredOperation(value: unknown): FormationOperation | undefined {
  if (!isRecord(value)) return undefined
  const id = optionalText(value.id, 128)
  const formation = isSquadFormation(value.formation) ? value.formation : undefined
  const task = optionalText(value.task, FORMATION_GOAL_MAX_LENGTH)
  const workspaceRoot = optionalText(value.workspaceRoot, CWD_MAX)
  const squadName = optionalText(value.squadName, 120)
  if (typeof id !== 'string' || formation === undefined || typeof task !== 'string' || typeof workspaceRoot !== 'string' || typeof squadName !== 'string') return undefined
  if (!isRecord(value.plan) || !Array.isArray(value.plan.slots) || !Array.isArray(value.plan.steps)) return undefined
  const objectives = gateSquadObjectives(value.objectives)
  if ('reason' in objectives) return undefined
  if (typeof value.maxRework !== 'number' || typeof value.timeoutMs !== 'number' || typeof value.confirmBriefing !== 'boolean') return undefined
  if (typeof value.phase !== 'string' || !['briefing', 'battle', 'won', 'lost', 'ended'].includes(value.phase)) return undefined
  if (typeof value.paused !== 'boolean' || typeof value.currentStepIndex !== 'number' || !isRecord(value.tasks) || !isRecord(value.reworks)) return undefined
  if (!Array.isArray(value.lessons) || !Array.isArray(value.debriefs) || !Array.isArray(value.skills)) return undefined
  if (!isFiniteNumber(value.createdAt) || !isFiniteNumber(value.updatedAt) || typeof value.budgetRaiseCount !== 'number') return undefined

  const lessons: FormationLesson[] = []
  for (const item of value.lessons.slice(-MAX_LESSONS_PER_OPERATION)) {
    if (!isRecord(item) || typeof item.text !== 'string' || !isFiniteNumber(item.at) || typeof item.opId !== 'string') return undefined
    lessons.push({ text: item.text.slice(0, LESSON_TEXT_MAX), at: item.at, opId: item.opId, ...(typeof item.target === 'string' ? { target: item.target } : {}) })
  }
  const skills: FormationSkillSpec[] = []
  for (const item of value.skills) {
    if (!isRecord(item) || !isPrivateSkillName(item.name) || typeof item.description !== 'string' || typeof item.content !== 'string') return undefined
    skills.push({ name: item.name, description: item.description, content: item.content })
  }
  const debriefs: FormationDebriefRecord[] = []
  for (const item of value.debriefs.slice(-MAX_DEBRIEF_RECORDS)) {
    if (!isRecord(item) || !isFiniteNumber(item.at) || typeof item.won !== 'boolean' || typeof item.text !== 'string' || !Array.isArray(item.runs)) return undefined
    const runs: FormationDebriefRecord['runs'] extends ReadonlyArray<infer R> ? R[] : never = []
    for (const r of item.runs.slice(0, 32)) {
      if (!isRecord(r) || typeof r.command !== 'string' || typeof r.ok !== 'boolean' || typeof r.timedOut !== 'boolean' || !isFiniteNumber(r.durationMs) || typeof r.tail !== 'string') continue
      runs.push({
        command: r.command,
        ...(typeof r.dir === 'string' ? { dir: r.dir } : {}),
        ok: r.ok,
        exitCode: typeof r.exitCode === 'number' ? r.exitCode : null,
        timedOut: r.timedOut,
        durationMs: r.durationMs,
        tail: r.tail.slice(-PERSISTED_TAIL_MAX),
      })
    }
    debriefs.push({ at: item.at, won: item.won, text: item.text.slice(0, 8_000), runs })
  }

  const plan = value.plan as unknown as FormationPlan
  return {
    id,
    ...(typeof value.squadId === 'string' ? { squadId: value.squadId } : {}),
    squadName,
    formation,
    task,
    workspaceRoot,
    ...(typeof value.leadSessionId === 'string' ? { leadSessionId: value.leadSessionId } : {}),
    plan,
    objectives: objectives.value,
    ...(isFiniteNumber(value.budgetCny) ? { budgetCny: value.budgetCny } : {}),
    ...(isFiniteNumber(value.budgetTokens) ? { budgetTokens: value.budgetTokens } : {}),
    maxRework: value.maxRework,
    timeoutMs: value.timeoutMs,
    confirmBriefing: value.confirmBriefing,
    phase: value.phase as FormationPhase,
    paused: value.paused,
    ...(value.pauseReason === 'budget' || value.pauseReason === 'user' ? { pauseReason: value.pauseReason } : {}),
    currentStepIndex: value.currentStepIndex,
    tasks: value.tasks as Record<string, FormationTaskProgress>,
    reworks: value.reworks as Record<string, number>,
    lessons,
    debriefs,
    skills,
    ...(typeof value.briefingAskId === 'string' ? { briefingAskId: value.briefingAskId } : {}),
    ...(typeof value.budgetAskId === 'string' ? { budgetAskId: value.budgetAskId } : {}),
    budgetRaiseCount: value.budgetRaiseCount,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(isFiniteNumber(value.briefingConfirmedAt) ? { briefingConfirmedAt: value.briefingConfirmedAt } : {}),
    ...(isFiniteNumber(value.finishedAt) ? { finishedAt: value.finishedAt } : {}),
  }
}
