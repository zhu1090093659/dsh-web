import { existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AgentsError, isAgentsError } from '../core/errors.ts'
import type { UnifiedAsk, UnifiedAskQuestionInput } from '../core/ask.ts'
import {
  LESSON_TEXT_MAX,
  MAX_LESSONS_PER_OPERATION,
  listFormationPresets,
  planFormation,
  type FormationCandidate,
  type FormationLesson,
} from '../core/formation.ts'
import {
  buildDebriefText,
  buildFormationBriefing,
  buildFormationHostMessage,
  lessonFromObjectiveFailure,
  objectiveLine,
} from '../core/formation-briefing.ts'
import {
  applyBriefingGo,
  applyFinish,
  applyPause,
  claimDispatch,
  createMachineSnapshot,
  dispatchableTasks,
  evaluateDebriefOutcome,
  reportTasks,
  type DispatchableTask,
  type FormationMachineSnapshot,
} from '../core/formation-machine.ts'
import type {
  FormationDebriefRecord,
  FormationOperation,
  FormationOperationView,
  FormationStartInput,
  FormationStepBody,
} from '../core/formation-record.ts'
import type { FormationSkillSpec } from '../core/private-skill.ts'
import { builtinFormationSkillSpec } from '../core/private-skill.ts'
import { FormationOperationStore } from './formation-store.ts'
import {
  materializePrivateSkills,
  privateSkillsRoot,
  type MaterializedPrivateSkill,
  type PrivateSkillBinder,
} from './formation-skills.ts'
import { runObjectivesForDebrief, type ObjectiveCommandRunner, type ObjectiveRun } from './objectives.ts'
import type { HostSessionMessenger } from './host-messaging.ts'

export interface FormationAskFace {
  openAsk(input: {
    readonly source: UnifiedAsk['source']
    readonly title: string
    readonly detail?: string
    readonly code?: string
    readonly danger?: boolean
    readonly sessionId?: string
    readonly questions: readonly UnifiedAskQuestionInput[]
  }): {
    readonly ask: UnifiedAsk
    readonly answer: Promise<{ readonly askId: string; readonly version: number; readonly answers: ReadonlyArray<{ readonly id: string; readonly selected: readonly string[]; readonly custom?: string }> }>
  }
  closeAsk?(askId: string, reason: 'withdrawn'): boolean
}

export interface FormationSpendTotals {
  readonly costCny: number
  readonly tokens: number
  readonly calls: number
}

export interface FormationUsageFace {
  spendSince(sinceMs: number): FormationSpendTotals | undefined
  onSpend?(listener: () => void): () => void
}

export interface FormationServiceOptions {
  readonly dir?: string
  readonly now?: () => number
  readonly idFactory?: () => string
  readonly asks?: FormationAskFace
  readonly usage?: () => FormationUsageFace | undefined
  readonly skillBinder?: PrivateSkillBinder
  readonly resolveAgent?: (sessionId: string) => Agent | undefined
  readonly messenger?: HostSessionMessenger
  readonly objectiveRunner?: ObjectiveCommandRunner
  readonly resolveWorkspaceRoot?: (input: { squadId?: string; cwd?: string; leadSessionId?: string }) => string | undefined
  readonly resolveCandidates?: (input: { squadId?: string; explicit?: readonly FormationCandidate[] }) =>
    | { candidates: FormationCandidate[]; squadName?: string }
    | { reason: string; code?: 'invalid-request' | 'team-not-found' }
  readonly lookupExtraTarget?: (ref: string) => FormationCandidate | undefined
  readonly log?: (message: string, detail?: unknown) => void
}

export interface FormationStartResult {
  readonly operation: FormationOperationView
  readonly briefing: string
  readonly askId?: string
}

export interface ClaimedDispatchItem {
  readonly slotKey: string
  readonly target: string
  readonly role: string
  readonly stepIndex: number
  readonly what: string
  readonly area?: string
  readonly suggestedName: string
  readonly description: string
  readonly prompt: string
  readonly worktree?: { readonly path: string; readonly branch: string }
}

export type FormationStepResult = {
  readonly operation: FormationOperationView
  readonly action: string
  readonly message: string
  readonly dispatchable?: readonly DispatchableTask[]
  readonly claimed?: readonly ClaimedDispatchItem[]
  readonly failures?: ReadonlyArray<{ readonly slotKey: string; readonly ok: boolean; readonly summary?: string }>
  readonly allStepsDone?: boolean
  readonly needsUser?: boolean
  readonly exhaustedSlots?: readonly string[]
  readonly readyForDebrief?: boolean
  readonly currentStep?: FormationOperation['plan']['steps'][number]
}

export interface FormationDebriefResult {
  readonly operation: FormationOperationView
  readonly won: boolean
  readonly text: string
  readonly runs: readonly ObjectiveRun[]
  readonly lessonsAdded: readonly string[]
}

function without<K extends keyof FormationOperation>(op: FormationOperation, keys: readonly K[]): Omit<FormationOperation, K> {
  const copy: Partial<FormationOperation> = { ...op }
  for (const key of keys) delete copy[key]
  return copy as Omit<FormationOperation, K>
}

function isTerminalPhase(phase: string): boolean {
  return phase === 'won' || phase === 'lost' || phase === 'ended'
}

function machineSnapshotOf(op: FormationOperation): FormationMachineSnapshot {
  return {
    phase: op.phase,
    paused: op.paused,
    ...(op.pauseReason === undefined ? {} : { pauseReason: op.pauseReason }),
    currentStepIndex: op.currentStepIndex,
    tasks: { ...op.tasks },
    reworks: { ...op.reworks },
  }
}

function withMachine(op: FormationOperation, state: FormationMachineSnapshot, now: number): FormationOperation {
  const base = without(op, ['pauseReason'])
  return {
    ...base,
    phase: state.phase,
    paused: state.paused,
    ...(state.pauseReason === undefined ? {} : { pauseReason: state.pauseReason }),
    currentStepIndex: state.currentStepIndex,
    tasks: { ...state.tasks },
    reworks: { ...state.reworks },
    updatedAt: now,
  }
}

function inline(value: string): string {
  return value.replace(/\s+/gu, ' ').trim()
}

function slugOpShort(opId: string): string {
  const clean = opId.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()
  return clean === '' ? 'op' : clean.slice(0, 8)
}

export function suggestTeammateName(opId: string, slotKey: string): string {
  const slotSlug = slotKey.toLowerCase().replace(/[^a-z0-9-]/g, '-')
  const candidate = ('s' + slugOpShort(opId).slice(0, 7) + '-' + slotSlug).slice(0, 32).replace(/-+$/, '')
  return candidate.length > 1 ? candidate : 'squad-' + slotSlug.slice(0, 20)
}

function mergeLessons(existing: readonly FormationLesson[], added: readonly FormationLesson[]): FormationLesson[] {
  const out: FormationLesson[] = []
  const keys = new Set<string>()
  for (const lesson of [...existing, ...added]) {
    const key = (lesson.target ?? '') + '|' + lesson.text
    if (keys.has(key)) continue
    keys.add(key)
    out.push(lesson)
  }
  return out.length > MAX_LESSONS_PER_OPERATION ? out.slice(out.length - MAX_LESSONS_PER_OPERATION) : out
}

function briefingAskDetail(op: FormationOperation): string {
  const eng = op.plan.slots.find(slot => slot.role === 'engineer')
  const rev = op.plan.slots.find(slot => slot.role === 'reviewer')
  const objectives = op.objectives.map(item => '- ' + objectiveLine(item))
  const budgetParts: string[] = []
  if (op.budgetCny !== undefined) budgetParts.push('CNY ' + String(op.budgetCny))
  if (op.budgetTokens !== undefined) budgetParts.push(String(op.budgetTokens) + ' tokens')
  const lines = [
    'Task: ' + op.task,
    'Formation: ' + op.formation + ' (' + String(op.plan.steps.length) + ' steps) in ' + op.workspaceRoot,
    'Play: ' + op.plan.play,
    'Reviewer: ' + (rev?.agentKind ?? 'none') + ' vs first engineer ' + (eng?.agentKind ?? 'none'),
    'Budget: ' + (budgetParts.length === 0 ? 'none set' : budgetParts.join(', ')),
    'Objectives:',
    ...(objectives.length === 0 ? ['- reviewer signoff (none set)'] : objectives.slice(0, 16)),
  ]
  return lines.join('\n').slice(0, 2_000)
}

export class FormationService {
  readonly #options: FormationServiceOptions
  readonly #now: () => number
  readonly #idFactory: () => string
  readonly #privateRoot: string
  readonly #store: FormationOperationStore | undefined
  readonly #failure: Error | undefined
  readonly #ops = new Map<string, FormationOperation>()
  readonly #materialized = new Map<string, MaterializedPrivateSkill[]>()
  readonly #boundSkills = new Map<string, { agent: Agent; dispose: () => void }>()
  readonly #pending = new Set<Promise<unknown>>()
  readonly #abort = new AbortController()
  #subscribedUsage: FormationUsageFace | undefined
  #unsubscribeUsage: (() => void) | undefined
  #disposed = false

  constructor(options: FormationServiceOptions) {
    this.#options = options
    this.#now = options.now ?? (() => Date.now())
    this.#idFactory = options.idFactory ?? (() => crypto.randomUUID())
    const dir = options.dir
    this.#privateRoot = privateSkillsRoot(dir)
    let store: FormationOperationStore | undefined
    let failure: Error | undefined
    try {
      store = FormationOperationStore.open(dir === undefined ? {} : { dir })
      for (const op of store.snapshot()) this.#ops.set(op.id, op)
    } catch (error) {
      failure = isAgentsError(error) ? error : new AgentsError('ledger-corrupt', error instanceof Error ? error.message : String(error))
    }
    this.#store = store
    this.#failure = failure
    this.#syncUsageSubscription()

    if (store !== undefined && options.asks !== undefined) {
      for (const op of this.#ops.values()) {
        if (op.phase === 'briefing' && !op.paused) {
          this.#openBriefingAsk(op)
        } else if (op.phase === 'battle' || op.phase === 'briefing') {
          this.checkBudget(op.id)
        }
      }
    }
  }

  dispose(): void {
    this.#disposed = true
    this.#abort.abort()
    this.#unsubscribeUsage?.()
    this.#unsubscribeUsage = undefined
    this.#subscribedUsage = undefined
    for (const bound of this.#boundSkills.values()) {
      try { bound.dispose() } catch { /* Disposal is best-effort. */ }
    }
    this.#boundSkills.clear()
    this.#materialized.clear()
    this.#ops.clear()
    this.#store?.dispose()
  }

  async whenIdle(): Promise<void> {
    for (let pass = 0; pass < 20; pass += 1) {
      await Promise.resolve()
      if (this.#pending.size === 0) {
        await Promise.resolve()
        if (this.#pending.size === 0) return
      }
      await Promise.allSettled([...this.#pending])
    }
  }

  listPresets() {
    return listFormationPresets()
  }

  refreshUsageFeed(): void {
    this.#syncUsageSubscription()
  }

  listViews(): FormationOperationView[] {
    this.#syncUsageSubscription()
    return [...this.#ops.values()]
      .sort((a, b) => (b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : a.id < b.id ? 1 : -1))
      .slice(0, 50)
      .map(op => this.#toView(op))
  }

  getView(operationId: string): FormationOperationView {
    this.#syncUsageSubscription()
    return this.#toView(this.#requireOp(operationId))
  }

  start(input: FormationStartInput, context?: { readonly leadSessionId?: string }): FormationStartResult {
    const store = this.#requireStore()
    void store
    if (this.#disposed) throw new AgentsError('ledger-owned', 'the formation service is disposed')
    const leadSessionId = context?.leadSessionId ?? input.leadSessionId
    const builtin = builtinFormationSkillSpec(input.formation)
    if (input.skills.some(skill => skill.name === builtin.name)) {
      throw new AgentsError('invalid-request', 'skill name ' + builtin.name + ' is reserved for the built-in formation skill')
    }
    const skillSpecs: FormationSkillSpec[] = [builtin, ...input.skills]

    const workspaceInput: { squadId?: string; cwd?: string; leadSessionId?: string } = {}
    if (input.squadId !== undefined) workspaceInput.squadId = input.squadId
    if (input.cwd !== undefined) workspaceInput.cwd = input.cwd
    if (leadSessionId !== undefined) workspaceInput.leadSessionId = leadSessionId
    const resolvedRoot = this.#options.resolveWorkspaceRoot?.(workspaceInput)
    if (resolvedRoot === undefined || resolvedRoot.trim() === '') {
      throw new AgentsError('workspace-unknown', 'cannot determine a workspace root for this formation; pass cwd or use a squad/session with a workspace directory')
    }
    const workspaceRoot = resolve(resolvedRoot)
    if (!existsSync(workspaceRoot)) {
      throw new AgentsError('workspace-unknown', 'workspace root directory does not exist: ' + workspaceRoot)
    }

    let candidates: FormationCandidate[] = []
    let squadName = input.squadName ?? (input.formation.charAt(0).toUpperCase() + input.formation.slice(1) + ' squad')
    if (this.#options.resolveCandidates !== undefined && (input.squadId !== undefined || input.candidates === undefined)) {
      const resolved = this.#options.resolveCandidates({
        ...(input.squadId === undefined ? {} : { squadId: input.squadId }),
        ...(input.candidates === undefined ? {} : { explicit: input.candidates }),
      })
      if ('reason' in resolved) {
        throw new AgentsError(resolved.code ?? 'invalid-request', resolved.reason)
      }
      candidates = [...resolved.candidates]
      if (input.squadName === undefined && resolved.squadName !== undefined) squadName = resolved.squadName
    } else if (input.candidates !== undefined) {
      candidates = [...input.candidates]
    }

    const refs = [
      ...(input.engineerTargets ?? []),
      ...(input.reviewerTarget === undefined ? [] : [input.reviewerTarget]),
      ...(input.scoutTarget === undefined ? [] : [input.scoutTarget]),
    ]
    for (const ref of refs) {
      if (candidates.some(candidate => candidate.target === ref || candidate.name === ref)) continue
      const extra = this.#options.lookupExtraTarget?.(ref)
      if (extra !== undefined && !candidates.some(candidate => candidate.target === extra.target)) {
        candidates.push(extra)
      }
    }

    const planResult = planFormation({
      formation: input.formation,
      candidates,
      task: input.task,
      ...(input.engineerTargets === undefined ? {} : { engineerTargets: input.engineerTargets }),
      ...(input.engineerCount === undefined ? {} : { engineerCount: input.engineerCount }),
      ...(input.reviewerTarget === undefined ? {} : { reviewerTarget: input.reviewerTarget }),
      ...(input.scoutTarget === undefined ? {} : { scoutTarget: input.scoutTarget }),
      ...(input.areas === undefined ? {} : { areas: input.areas }),
      objectives: input.objectives,
    })
    if ('reason' in planResult) throw new AgentsError('invalid-request', planResult.reason)

    const opId = this.#idFactory()
    const extraForbidden = [
      join(workspaceRoot, '.agents', 'skills'),
      join(workspaceRoot, '.dsh', 'skills'),
    ]
    const materialized = materializePrivateSkills(skillSpecs, { privateRoot: this.#privateRoot, extraForbiddenRoots: extraForbidden })

    const carried = input.squadId !== undefined ? this.#carryLessons(input.squadId) : []
    const now = this.#now()
    const initialPhase = input.confirmBriefing ? 'briefing' : 'battle'
    const snap = createMachineSnapshot(initialPhase)

    const op: FormationOperation = {
      id: opId,
      ...(input.squadId === undefined ? {} : { squadId: input.squadId }),
      squadName,
      formation: input.formation,
      task: input.task,
      workspaceRoot,
      ...(leadSessionId === undefined ? {} : { leadSessionId }),
      plan: planResult.value,
      objectives: input.objectives,
      ...(input.budgetCny === undefined ? {} : { budgetCny: input.budgetCny }),
      ...(input.budgetTokens === undefined ? {} : { budgetTokens: input.budgetTokens }),
      maxRework: input.maxRework,
      timeoutMs: input.timeoutMs,
      confirmBriefing: input.confirmBriefing,
      phase: initialPhase,
      paused: false,
      currentStepIndex: snap.currentStepIndex,
      tasks: snap.tasks,
      reworks: snap.reworks,
      lessons: carried,
      debriefs: [],
      skills: skillSpecs,
      budgetRaiseCount: 0,
      createdAt: now,
      updatedAt: now,
      ...(initialPhase === 'battle' ? { briefingConfirmedAt: now } : {}),
    }

    const saved = this.#commit(op)
    this.#materialized.set(saved.id, materialized)
    this.#syncUsageSubscription()
    this.ensureSkillsBound(saved)
    this.checkBudget(saved.id)

    let current = this.#requireOp(saved.id)
    let askId: string | undefined
    if (current.phase === 'briefing') askId = this.#openBriefingAsk(current)
    current = this.#requireOp(saved.id)

    const briefing = buildFormationBriefing({
      opId: current.id,
      squadName: current.squadName,
      plan: current.plan,
      task: current.task,
      workspaceRoot: current.workspaceRoot,
      objectives: current.objectives,
      ...(current.budgetCny === undefined ? {} : { budgetCny: current.budgetCny }),
      ...(current.budgetTokens === undefined ? {} : { budgetTokens: current.budgetTokens }),
      budgetUnmeasurable: this.#isBudgetUnmeasurable(current),
      maxRework: current.maxRework,
      confirmBriefing: current.confirmBriefing,
      lessons: current.lessons,
      privateSkills: current.skills.map(skill => skill.name),
    })

    return {
      operation: this.#toView(current),
      briefing,
      ...(askId === undefined ? {} : { askId }),
    }
  }

  step(input: FormationStepBody, context?: { readonly callerSessionId?: string }): FormationStepResult {
    this.#syncUsageSubscription()
    const initial = this.#requireOp(input.operationId)
    this.checkBudget(initial.id)
    let op = this.#requireOp(input.operationId)
    this.ensureSkillsBound(op)
    const opts = { maxRework: op.maxRework, task: op.task }

    if (input.action === 'next') {
      const snap = machineSnapshotOf(op)
      const allowed = dispatchableTasks(snap, op.plan.steps, op.plan.slots, opts)
      const currentStep = op.plan.steps[op.currentStepIndex]
      const exhausted = this.#exhaustedSlots(op)
      const readyForDebrief = op.phase === 'battle' && !op.paused && op.currentStepIndex >= op.plan.steps.length
      return {
        operation: this.#toView(op),
        action: 'next',
        message: this.#nextMessage(op, allowed.length, readyForDebrief, exhausted),
        dispatchable: allowed,
        ...(currentStep === undefined ? {} : { currentStep }),
        allStepsDone: op.phase === 'battle' && op.currentStepIndex >= op.plan.steps.length,
        needsUser: exhausted.length > 0,
        exhaustedSlots: exhausted,
        readyForDebrief,
      }
    }

    if (input.action === 'start') {
      const result = claimDispatch(machineSnapshotOf(op), op.plan.steps, op.plan.slots, input.slotKeys ?? [], opts)
      if ('error' in result) throw new AgentsError(result.error, result.reason)
      const next = withMachine(op, result.value.state, this.#now())
      const saved = this.#commit(next)
      this.ensureSkillsBound(saved)
      const claimed = result.value.claimed.map(item => this.#claimedItem(saved, item))
      return {
        operation: this.#toView(saved),
        action: 'start',
        message: 'Claimed ' + String(claimed.length) + ' slot(s) on the Host. Start DSH targets with agents_delegate({ target, prompt, name }) using the exact target, prompt and suggestedName returned in claimed; for race engineers create the given worktree branch before editing.',
        claimed,
      }
    }

    if (input.action === 'report') {
      const result = reportTasks(machineSnapshotOf(op), op.plan.steps, op.plan.slots, input.reports ?? [], op.maxRework)
      if ('error' in result) throw new AgentsError(result.error, result.reason)
      const now = this.#now()
      const added: FormationLesson[] = []
      for (const failure of result.value.failures) {
        const slot = op.plan.slots.find(candidate => candidate.key === failure.slotKey)
        const summary = failure.summary ?? 'task failed without summary'
        added.push({
          text: inline('Rework on ' + failure.slotKey + ': ' + summary).slice(0, LESSON_TEXT_MAX),
          at: now,
          opId: op.id,
          ...(slot === undefined ? {} : { target: slot.target }),
        })
      }
      const merged = withMachine(op, result.value.state, now)
      const withLessons: FormationOperation = { ...merged, lessons: mergeLessons(op.lessons, added) }
      const saved = this.#commit(withLessons)
      const message = result.value.needsUser
        ? 'Rework budget exhausted for ' + result.value.exhaustedSlots.join(', ') + '; ask the user whether to continue with a higher limit or end this operation.'
        : result.value.allStepsDone
          ? 'Every step is done. Call squad_formation_debrief now to run the objectives for real.'
          : 'Report recorded; check action next for the remaining or current-step slots.'
      return {
        operation: this.#toView(saved),
        action: 'report',
        message,
        failures: result.value.failures,
        allStepsDone: result.value.allStepsDone,
        needsUser: result.value.needsUser,
        exhaustedSlots: result.value.exhaustedSlots,
      }
    }

    if (input.action === 'lesson') {
      const now = this.#now()
      const lesson: FormationLesson = {
        text: (input.text ?? '').trim().slice(0, LESSON_TEXT_MAX),
        at: now,
        opId: op.id,
        ...(input.target === undefined ? {} : { target: input.target }),
      }
      const saved = this.#commit({ ...op, lessons: mergeLessons(op.lessons, [lesson]), updatedAt: now })
      return { operation: this.#toView(saved), action: 'lesson', message: 'Lesson recorded; it will ride into later briefings for this target.' }
    }

    if (input.action === 'pause') {
      const next = withMachine(op, applyPause(machineSnapshotOf(op), true, op.pauseReason ?? 'user'), this.#now())
      const saved = this.#commit(next)
      return { operation: this.#toView(saved), action: 'pause', message: 'Operation paused; squad_formation_step refuses new claims until resumed.' }
    }

    if (input.action === 'resume') {
      if (isTerminalPhase(op.phase)) throw new AgentsError('formation-gate', 'an ended or won operation cannot be resumed')
      if (op.pauseReason === 'budget') {
        const over = this.#budgetExceeded(op)
        if (over.exceeded) {
          throw new AgentsError('formation-paused', 'budget is still over the limit; the user must raise budget via the Unified Ask or end the operation')
        }
      }
      const next = withMachine(op, applyPause(machineSnapshotOf(op), false), this.#now())
      const saved = this.#commit(next)
      return { operation: this.#toView(saved), action: 'resume', message: 'Operation resumed.' }
    }

    const asks = this.#options.asks
    if (op.briefingAskId !== undefined) asks?.closeAsk?.(op.briefingAskId, 'withdrawn')
    if (op.budgetAskId !== undefined) asks?.closeAsk?.(op.budgetAskId, 'withdrawn')
    const now = this.#now()
    const clean = without(op, ['briefingAskId', 'budgetAskId', 'pauseReason', 'finishedAt'])
    const finished = withMachine(clean as FormationOperation, applyFinish(machineSnapshotOf(op), input.lost === true ? 'lost' : 'ended'), now)
    const saved = this.#commit({ ...finished, finishedAt: now })
    if (saved.leadSessionId !== undefined && (context?.callerSessionId === undefined || context.callerSessionId !== saved.leadSessionId)) {
      this.#track(this.#notify(saved, buildFormationHostMessage(saved.id, [
        'This formation operation was ended by the operator (' + saved.phase + ')' + (input.text === undefined ? '' : ': ' + input.text) + '.',
        'Do not start or continue members for it. Report the outcome to the user.',
      ])))
    }
    return { operation: this.#toView(saved), action: 'end', message: 'Operation closed as ' + saved.phase + '.' }
  }

  async debrief(input: { operationId: string; signoff?: boolean }, context?: { readonly callerSessionId?: string }): Promise<FormationDebriefResult> {
    void context
    this.#syncUsageSubscription()
    const op = this.#requireOp(input.operationId)
    if (isTerminalPhase(op.phase)) {
      throw new AgentsError('formation-gate', 'operation is already ' + op.phase + ' and cannot be debriefed again')
    }
    if (op.phase === 'briefing') {
      throw new AgentsError('formation-gate', 'briefing must be confirmed by the human user before debrief')
    }

    const runs = await runObjectivesForDebrief(op.objectives, {
      workspaceRoot: op.workspaceRoot,
      timeoutMs: op.timeoutMs,
      signal: this.#abort.signal,
      ...(this.#options.objectiveRunner === undefined ? {} : { runner: this.#options.objectiveRunner }),
    })

    const current = this.#requireOp(op.id)
    const now = this.#now()
    if (isTerminalPhase(current.phase)) {
      const text = 'Formation operation ' + current.id + ' already closed as ' + current.phase + ' while objectives were running.'
      return { operation: this.#toView(current), won: false, text, runs, lessonsAdded: [] }
    }

    const won = evaluateDebriefOutcome(current.objectives.length, runs, input.signoff)
    const summaryRuns = runs.map(run => ({
      command: run.command,
      ...(run.dir === undefined ? {} : { dir: run.dir }),
      ok: run.ok,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      durationMs: run.durationMs,
      tail: run.tail,
    }))
    const text = buildDebriefText(current.id, won, current.objectives.length, summaryRuns, input.signoff)
    const record: FormationDebriefRecord = {
      at: now,
      won,
      text: text.slice(0, 8_000),
      runs: runs.map(run => ({
        command: run.command,
        ...(run.dir === undefined ? {} : { dir: run.dir }),
        ok: run.ok,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        durationMs: run.durationMs,
        tail: run.tail.slice(-2_000),
      })),
    }
    const lessonsAdded: FormationLesson[] = runs.filter(run => !run.ok).map((run) => {
      const target = this.#ownerTargetForObjective(current, run)
      return {
        text: lessonFromObjectiveFailure(run),
        at: now,
        opId: current.id,
        ...(target === undefined ? {} : { target }),
      }
    })

    const lessons = mergeLessons(current.lessons, lessonsAdded)
    const base = without(current, ['finishedAt'])
    const finished = won
      ? withMachine(base as FormationOperation, applyFinish(machineSnapshotOf(current), 'won'), now)
      : base as FormationOperation
    const next: FormationOperation = {
      ...finished,
      lessons,
      debriefs: [...current.debriefs, record].slice(-10),
      ...(won ? { finishedAt: now } : { updatedAt: now }),
    }
    const saved = this.#commit(next)

    if (won && saved.leadSessionId !== undefined && !this.#disposed) {
      this.#track(this.#notify(saved, buildFormationHostMessage(saved.id, [
        'Debrief passed: all objectives ran green (or reviewer signoff where no objectives were set). Operation is won.',
        'Land only the winning branch(es) if this was a race; never push to main directly unless the user asked. Tell the user the result in two or three lines.',
      ])))
    }

    return {
      operation: this.#toView(saved),
      won,
      text,
      runs,
      lessonsAdded: lessonsAdded.map(item => item.text),
    }
  }

  checkBudget(operationId: string): void {
    if (this.#disposed || this.#store === undefined) return
    const op = this.#ops.get(operationId)
    if (op === undefined || isTerminalPhase(op.phase)) return
    if (op.paused && (op.pauseReason !== 'budget' || op.budgetAskId !== undefined)) return
    const budget = this.#budgetExceeded(op)
    if (!budget.exceeded) return

    const totals = budget.totals
    const now = this.#now()
    let next: FormationOperation = {
      ...without(op, ['pauseReason', 'budgetAskId']),
      paused: true,
      pauseReason: 'budget',
      updatedAt: now,
    }
    const savedPause = this.#commit(next)
    next = savedPause

    const detail = [
      'Squad operation ' + op.id + ' (' + op.formation + ') exceeded its budget.',
      'Spent since start: CNY ' + (totals?.costCny ?? 0).toFixed(2) + ' and ' + String(totals?.tokens ?? 0) + ' tokens (' + String(totals?.calls ?? 0) + ' calls).',
      'Limits: CNY ' + (op.budgetCny === undefined ? 'none' : String(op.budgetCny)) + ', tokens ' + (op.budgetTokens === undefined ? 'none' : String(op.budgetTokens)) + '.',
    ].join('\n')

    let askId: string | undefined
    const asks = this.#options.asks
    if (asks !== undefined) {
      try {
        const opened = asks.openAsk({
          source: 'question',
          code: 'formation-budget',
          title: 'Budget exceeded: ' + op.squadName,
          detail,
          danger: true,
          ...(op.leadSessionId === undefined ? {} : { sessionId: op.leadSessionId }),
          questions: [{
            id: 'budget',
            header: 'Budget',
            question: 'The squad is paused over budget. Raise budget and resume, or end the operation?',
            multi: false,
            custom: true,
            options: [
              { label: 'Raise budget', description: 'Double the exceeded budget cap and resume, or type a higher total limit in custom text.' },
              { label: 'End operation', description: 'Close the operation now and do not start more members.' },
            ],
          }],
        })
        askId = opened.ask.askId
        next = this.#commit({ ...(without(this.#requireOp(op.id), ['budgetAskId']) as FormationOperation), budgetAskId: askId })
        void opened.answer.then(
        result => this.#applyBudgetDecision(op.id, opened.ask.askId, result.answers),
        error => this.#onAskError(op.id, 'budgetAskId', opened.ask.askId, error),
      ).catch(error => { if (!this.#disposed) this.#options.log?.('budget answer handler failed', error) })
      } catch (error) {
        this.#options.log?.('formation budget Unified Ask could not be opened; operation stays paused', error)
      }
    }

    this.#track(this.#notify(next, buildFormationHostMessage(op.id, [
      'Budget limit exceeded: the operation is paused and the user is being asked via Unified Ask' + (askId === undefined ? ' (ask surface unavailable; operation stays paused)' : ' (askId ' + askId + ')') + '.',
      'Detail: ' + inline(detail),
      'Do not claim or start more members while paused. Wait for the Host message carrying the user budget decision.',
    ])))
  }

  ensureSkillsBound(op: FormationOperation): void {
    const binder = this.#options.skillBinder
    if (binder === undefined || op.leadSessionId === undefined || isTerminalPhase(op.phase)) return
    const agent = this.#options.resolveAgent?.(op.leadSessionId)
    if (agent === undefined) return
    const existing = this.#boundSkills.get(op.id)
    if (existing !== undefined && existing.agent === agent) return
    if (existing !== undefined) {
      try { existing.dispose() } catch { /* Continue with fresh binding. */ }
      this.#boundSkills.delete(op.id)
    }
    let materialized = this.#materialized.get(op.id)
    if (materialized === undefined) {
      try {
        materialized = materializePrivateSkills(op.skills, {
          privateRoot: this.#privateRoot,
          extraForbiddenRoots: [
            join(op.workspaceRoot, '.agents', 'skills'),
            join(op.workspaceRoot, '.dsh', 'skills'),
          ],
        })
      } catch (error) {
        this.#options.log?.('private formation skills could not be materialized', error)
        return
      }
      this.#materialized.set(op.id, materialized)
    }
    try {
      const dispose = binder.bind(agent, materialized)
      this.#boundSkills.set(op.id, { agent, dispose })
    } catch (error) {
      this.#options.log?.('private formation skills could not be bound to Lead scope', error)
    }
  }

  #requireStore(): FormationOperationStore {
    if (this.#store !== undefined) return this.#store
    if (this.#failure !== undefined) {
      throw this.#failure instanceof AgentsError ? this.#failure : new AgentsError('ledger-corrupt', this.#failure.message)
    }
    throw new AgentsError('ledger-corrupt', 'the formation operations store is unavailable')
  }

  #requireOp(id: string): FormationOperation {
    this.#requireStore()
    const op = this.#ops.get(id)
    if (op === undefined) throw new AgentsError('formation-not-found', 'no formation operation has the id "' + id + '"')
    return op
  }

  #commit(next: FormationOperation): FormationOperation {
    const store = this.#requireStore()
    const saved = store.upsert(next)
    this.#ops.set(saved.id, saved)
    if (isTerminalPhase(saved.phase)) {
      const bound = this.#boundSkills.get(saved.id)
      if (bound !== undefined) {
        try { bound.dispose() } catch { /* Best-effort. */ }
        this.#boundSkills.delete(saved.id)
      }
      this.#materialized.delete(saved.id)
    }
    return saved
  }

  #toView(op: FormationOperation): FormationOperationView {
    const rest = without(op, ['skills'])
    const hasBudget = op.budgetCny !== undefined || op.budgetTokens !== undefined
    const spent = hasBudget && !this.#disposed ? this.#options.usage?.()?.spendSince(op.createdAt) : undefined
    return {
      ...rest,
      privateSkills: op.skills.map(skill => skill.name),
      budgetUnmeasurable: hasBudget && spent === undefined,
      ...(spent === undefined ? {} : { budgetSpentCny: spent.costCny, budgetSpentTokens: spent.tokens }),
    }
  }

  #isBudgetUnmeasurable(op: FormationOperation): boolean {
    if (op.budgetCny === undefined && op.budgetTokens === undefined) return false
    return this.#options.usage?.()?.spendSince(op.createdAt) === undefined
  }

  #budgetExceeded(op: FormationOperation): { exceeded: boolean; totals?: FormationSpendTotals } {
    if (op.budgetCny === undefined && op.budgetTokens === undefined) return { exceeded: false }
    const totals = this.#options.usage?.()?.spendSince(op.createdAt)
    if (totals === undefined) return { exceeded: false }
    const overCny = op.budgetCny !== undefined && totals.costCny > op.budgetCny
    const overTokens = op.budgetTokens !== undefined && totals.tokens > op.budgetTokens
    return overCny || overTokens ? { exceeded: true, totals } : { exceeded: false, totals }
  }

  #syncUsageSubscription(): void {
    if (this.#disposed) return
    const face = this.#options.usage?.()
    if (face === this.#subscribedUsage) return
    this.#unsubscribeUsage?.()
    this.#unsubscribeUsage = undefined
    this.#subscribedUsage = face
    if (face !== undefined && typeof face.onSpend === 'function') {
      this.#unsubscribeUsage = face.onSpend(() => { this.checkAllBudgets() })
    }
  }

  checkAllBudgets(): void {
    for (const id of [...this.#ops.keys()]) this.checkBudget(id)
  }

  #carryLessons(squadId: string): FormationLesson[] {
    const previous = [...this.#ops.values()]
      .filter(op => op.squadId === squadId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .flatMap(op => [...op.lessons].reverse())
      .slice(0, 12)
      .reverse()
    return mergeLessons([], previous)
  }

  #openBriefingAsk(op: FormationOperation): string | undefined {
    const asks = this.#options.asks
    if (asks === undefined) {
      this.#options.log?.('formation briefing needs confirmation but no Unified Ask monitor is mounted; operation stays in briefing gate')
      return undefined
    }
    if (op.briefingAskId !== undefined) return op.briefingAskId
    try {
      const opened = asks.openAsk({
        source: 'question',
        code: 'formation-briefing',
        title: 'Confirm formation briefing: ' + op.squadName + ' (' + op.formation + ')',
        detail: briefingAskDetail(op),
        ...(op.leadSessionId === undefined ? {} : { sessionId: op.leadSessionId }),
        questions: [{
          id: 'briefing',
          header: 'Briefing',
          question: 'Approve this formation briefing and open battle?',
          multi: false,
          custom: true,
          options: [
            { label: 'Go', description: 'Approve the plan and allow engineer rounds to start.' },
            { label: 'End operation', description: 'Decline the plan and end the operation without starting engineers.' },
          ],
        }],
      })
      this.#commit({ ...without(this.#requireOp(op.id), ['briefingAskId']) as FormationOperation, briefingAskId: opened.ask.askId })
      void opened.answer.then(
        result => this.#applyBriefingDecision(op.id, opened.ask.askId, result.answers),
        error => this.#onAskError(op.id, 'briefingAskId', opened.ask.askId, error),
      ).catch(error => { if (!this.#disposed) this.#options.log?.('briefing answer handler failed', error) })
      return opened.ask.askId
    } catch (error) {
      this.#options.log?.('failed to open formation briefing Unified Ask; operation stays in briefing gate', error)
      return undefined
    }
  }

  #applyBriefingDecision(opId: string, askId: string, answers: ReadonlyArray<{ readonly id: string; readonly selected: readonly string[]; readonly custom?: string }>): void {
    if (this.#disposed) return
    const op = this.#ops.get(opId)
    if (op === undefined || op.phase !== 'briefing' || op.briefingAskId !== askId) return
    const first = answers[0]
    const selected = first?.selected ?? []
    const custom = first?.custom?.trim()
    const declined = selected.includes('End operation') || (selected.length === 0 && custom !== undefined && /^(end|stop|cancel|reject|no)\b/i.test(custom))

    if (declined) {
      const now = this.#now()
      const clean = without(op, ['briefingAskId', 'finishedAt'])
      const next = { ...withMachine(clean as FormationOperation, applyFinish(machineSnapshotOf(op), 'ended'), now), finishedAt: now }
      const saved = this.#commit(next)
      this.#track(this.#notify(saved, buildFormationHostMessage(saved.id, [
        'The user declined the formation briefing. Operation closed as ended before battle.',
        ...(custom === undefined ? [] : ['User note: ' + custom.slice(0, 500)]),
        'Do not start any more members. Tell the user in one or two lines that the operation was not started.',
      ])))
      return
    }

    const now = this.#now()
    const clean = without(op, ['briefingAskId', 'finishedAt'])
    const next: FormationOperation = {
      ...(withMachine(clean as FormationOperation, applyBriefingGo(machineSnapshotOf(op)), now)),
      briefingConfirmedAt: now,
    }
    const saved = this.#commit(next)
    this.ensureSkillsBound(saved)
    this.#track(this.#notify(saved, buildFormationHostMessage(saved.id, [
      'The user confirmed the formation briefing. Battle phase is open.',
      ...(custom === undefined ? [] : ['User briefing note: ' + custom.slice(0, 600)]),
      'Formation play: ' + saved.plan.play,
      'Proceed through squad_formation_step (action next, then action start with allowed slotKeys) and start claimed teammates with agents_delegate.',
    ])))
  }

  #applyBudgetDecision(opId: string, askId: string, answers: ReadonlyArray<{ readonly id: string; readonly selected: readonly string[]; readonly custom?: string }>): void {
    if (this.#disposed) return
    const op = this.#ops.get(opId)
    if (op === undefined || op.budgetAskId !== askId || isTerminalPhase(op.phase)) return
    const first = answers[0]
    const selected = first?.selected ?? []
    const custom = first?.custom?.trim()
    const endChosen = selected.includes('End operation') || (selected.length === 0 && custom !== undefined && /^(end|stop|cancel|lost)\b/i.test(custom))

    if (endChosen) {
      const now = this.#now()
      const lost = custom !== undefined && /^lost\b/i.test(custom)
      const clean = without(op, ['pauseReason', 'budgetAskId', 'finishedAt'])
      const next = { ...withMachine(clean as FormationOperation, applyFinish(machineSnapshotOf(op), lost ? 'lost' : 'ended'), now), finishedAt: now }
      const saved = this.#commit(next)
      this.#track(this.#notify(saved, buildFormationHostMessage(saved.id, [
        'The user chose to end this operation over budget. It is closed now.',
        ...(custom === undefined ? [] : ['User note: ' + custom.slice(0, 400)]),
        'Do not start or continue any members. Report to the user in two or three lines.',
      ])))
      return
    }

    const totals = this.#options.usage?.()?.spendSince(op.createdAt)
    const spentCny = totals?.costCny ?? 0
    const spentTokens = totals?.tokens ?? 0
    const numMatch = custom === undefined ? null : /(\d+(?:\.\d+)?)/.exec(custom)
    const customNum = numMatch !== null ? Number(numMatch[1]) : undefined

    const clean = without(op, ['pauseReason', 'budgetAskId'])
    let nextCny: number | undefined
    if (op.budgetCny !== undefined || (op.budgetTokens === undefined && customNum !== undefined)) {
      const baseLimit = op.budgetCny ?? 0
      const doubled = Math.max(baseLimit * 2, spentCny * 2)
      const computed = customNum !== undefined && customNum > spentCny && customNum > baseLimit ? customNum : doubled
      nextCny = Math.round(computed * 100) / 100
    }
    let nextTokens: number | undefined
    if (op.budgetTokens !== undefined) {
      nextTokens = customNum !== undefined && op.budgetCny === undefined && customNum > spentTokens && customNum > op.budgetTokens
        ? Math.floor(customNum)
        : Math.ceil(Math.max(op.budgetTokens * 2, spentTokens * 2))
    }
    const next: FormationOperation = {
      ...clean,
      paused: false,
      budgetRaiseCount: op.budgetRaiseCount + 1,
      updatedAt: this.#now(),
      ...(nextCny === undefined ? {} : { budgetCny: nextCny }),
      ...(nextTokens === undefined ? {} : { budgetTokens: nextTokens }),
    }
    const saved = this.#commit(next)
    this.ensureSkillsBound(saved)
    const limits: string[] = []
    if (saved.budgetCny !== undefined) limits.push('CNY ' + String(saved.budgetCny))
    if (saved.budgetTokens !== undefined) limits.push(String(saved.budgetTokens) + ' tokens')
    this.#track(this.#notify(saved, buildFormationHostMessage(saved.id, [
      'The user raised the budget: the operation is unpaused and running again.',
      'New budget limit: ' + limits.join(' and ') + '. Spent so far: CNY ' + spentCny.toFixed(2) + ', ' + String(spentTokens) + ' tokens.',
      ...(custom !== undefined && numMatch !== null ? ['User budget note: ' + custom.slice(0, 400)] : custom !== undefined ? ['User budget note: ' + custom.slice(0, 400)] : []),
      'Continue remaining work via squad_formation_step (action next).',
    ])))
  }

  #onAskError(opId: string, field: 'briefingAskId' | 'budgetAskId', askId: string, error: unknown): void {
    if (this.#disposed) return
    const op = this.#ops.get(opId)
    if (op === undefined) return
    if (op[field] !== askId) return
    try {
      this.#commit(without(op, [field]) as FormationOperation)
    } catch (commitError) {
      this.#options.log?.('failed to clear retired formation ask id', commitError)
    }
    this.#options.log?.('formation Unified Ask closed before answering: ' + field, error)
  }

  #exhaustedSlots(op: FormationOperation): string[] {
    if (op.phase !== 'battle') return []
    const step = op.plan.steps[op.currentStepIndex]
    if (step === undefined) return []
    return step.tasks
      .filter((spec) => {
        const progress = op.tasks[String(op.currentStepIndex) + ':' + spec.slotKey]
        return progress?.status === 'failed' && (op.reworks[spec.slotKey] ?? 0) > op.maxRework
      })
      .map(spec => spec.slotKey)
  }

  #nextMessage(op: FormationOperation, allowedCount: number, readyForDebrief: boolean, exhausted: readonly string[]): string {
    if (isTerminalPhase(op.phase)) return 'Operation is ' + op.phase + '.'
    if (op.paused) return 'Operation is paused (' + (op.pauseReason ?? 'user') + '); wait for user/Host budget decision before starting more members.'
    if (op.phase === 'briefing') {
      return allowedCount > 0
        ? 'Briefing awaits human confirmation: only scout slots may run. Wait for the Host confirmation message before battle.'
        : 'Briefing awaits human confirmation: no engineer may start until the user answers the briefing Unified Ask.'
    }
    if (exhausted.length > 0) return 'Rework budget exhausted for ' + exhausted.join(', ') + '; ask the user before continuing.'
    if (readyForDebrief) return 'All steps are done; call squad_formation_debrief to run objectives.'
    return allowedCount > 0
      ? 'Step ' + String(op.currentStepIndex + 1) + ' (' + (op.plan.steps[op.currentStepIndex]?.title ?? '') + ') has ' + String(allowedCount) + ' dispatchable slot(s).'
      : 'Current step has in-flight tasks; report their results before advancing.'
  }

  #claimedItem(op: FormationOperation, item: DispatchableTask): ClaimedDispatchItem {
    const slot = op.plan.slots.find(candidate => candidate.key === item.slotKey)
    const short = slugOpShort(op.id)
    const branch = 'formation/' + short + '/' + item.slotKey
    const worktreePath = join(dirname(op.workspaceRoot), basename(op.workspaceRoot) + '.formation-' + short + '-' + item.slotKey)
    const isRaceWork = op.formation === 'race' && item.role === 'engineer'
    const worktree = isRaceWork ? { path: worktreePath, branch } : undefined

    const lessons = op.lessons
      .filter(lesson => lesson.target === undefined || lesson.target === item.target)
      .slice(-3)
      .map(lesson => lesson.text)
    const promptLines: string[] = [item.what]
    if (item.area !== undefined) promptLines.push('Own only this area: ' + item.area + ' (do not edit files outside it).')
    if (worktree !== undefined) {
      promptLines.push('Work in an isolated git worktree: run git worktree add ' + worktree.path + ' -b ' + worktree.branch + ' and do all edits and commits inside ' + worktree.path + '. Never edit the shared checkout or push.')
    }
    if (item.role === 'reviewer') {
      const engKind = op.plan.slots.find(candidate => candidate.role === 'engineer')?.agentKind ?? 'engineer'
      promptLines.push('You are the reviewer (' + (slot?.agentKind ?? '') + ', cross-checking first engineer ' + engKind + '). Review objectively, check diffs and run relevant checks; sign off only if sound, or list concrete failures for rework.')
    }
    if (lessons.length > 0) promptLines.push('Lessons from earlier reworks (apply them):\n- ' + lessons.join('\n- '))
    if (op.objectives.length > 0) {
      promptLines.push('Objective commands that must pass at debrief:\n' + op.objectives.map(o => '- ' + objectiveLine(o)).join('\n'))
    }
    promptLines.push('Reply with three clearly labeled sections: What I ran, What it showed, What I did not verify.')

    return {
      slotKey: item.slotKey,
      target: item.target,
      role: item.role,
      stepIndex: item.stepIndex,
      what: item.what,
      ...(item.area === undefined ? {} : { area: item.area }),
      suggestedName: suggestTeammateName(op.id, item.slotKey),
      description: item.name + ' (' + item.slotKey + ')',
      prompt: promptLines.join('\n\n'),
      ...(worktree === undefined ? {} : { worktree }),
    }
  }

  #ownerTargetForObjective(op: FormationOperation, run: { dir?: string }): string | undefined {
    if (run.dir !== undefined) {
      const slot = op.plan.slots.find(candidate => candidate.role === 'engineer' && candidate.area === run.dir)
      if (slot !== undefined) return slot.target
    }
    return op.plan.slots.find(candidate => candidate.role === 'engineer')?.target
  }

  #notify(op: FormationOperation, text: string): Promise<boolean> {
    const messenger = this.#options.messenger
    if (messenger === undefined || op.leadSessionId === undefined || this.#disposed) return Promise.resolve(false)
    return messenger(op.leadSessionId, text).catch((error: unknown) => {
      this.#options.log?.('formation Host message delivery failed', error)
      return false
    })
  }

  #track<T>(promise: Promise<T>): void {
    const tracked: Promise<void> = promise.then(
      () => undefined,
      (error: unknown) => {
        if (!this.#disposed) this.#options.log?.('formation background task failed', error)
      },
    )
    this.#pending.add(tracked)
    void tracked.finally(() => { this.#pending.delete(tracked) }).catch(() => undefined)
  }
}
