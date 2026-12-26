import type { FormationRole, FormationSlot, FormationStep } from './formation.ts'

export type FormationPhase = 'briefing' | 'battle' | 'won' | 'lost' | 'ended'
export type FormationTaskStatus = 'pending' | 'started' | 'done' | 'failed'

export interface FormationTaskProgress {
  readonly status: FormationTaskStatus
  readonly summary?: string
}

export interface FormationMachineSnapshot {
  readonly phase: FormationPhase
  readonly paused: boolean
  readonly pauseReason?: 'budget' | 'user'
  readonly currentStepIndex: number
  readonly tasks: Record<string, FormationTaskProgress>
  readonly reworks: Record<string, number>
}

export interface DispatchableTask {
  readonly key: string
  readonly slotKey: string
  readonly target: string
  readonly name: string
  readonly role: FormationRole
  readonly stepIndex: number
  readonly what: string
  readonly area?: string
  readonly status: FormationTaskStatus
  readonly reworks: number
  readonly parallel: boolean
}

const SUMMARY_MAX = 600
const BRIEFING_KEY_PREFIX = 'briefing:'

export function briefingTaskKey(slotKey: string): string {
  return BRIEFING_KEY_PREFIX + slotKey
}

export function stepTaskKey(stepIndex: number, slotKey: string): string {
  return String(stepIndex) + ':' + slotKey
}

function statusOf(tasks: Readonly<Record<string, FormationTaskProgress>>, key: string): FormationTaskStatus {
  return tasks[key]?.status ?? 'pending'
}

export function createMachineSnapshot(initialPhase: 'briefing' | 'battle'): FormationMachineSnapshot {
  return {
    phase: initialPhase,
    paused: false,
    currentStepIndex: 0,
    tasks: {},
    reworks: {},
  }
}

export function computeCurrentStepIndex(
  steps: readonly FormationStep[],
  tasks: Readonly<Record<string, FormationTaskProgress>>,
  fromIndex: number,
): number {
  let index = fromIndex
  while (index < steps.length) {
    const step = steps[index]
    if (step === undefined) break
    const allDone = step.tasks.every(task => statusOf(tasks, stepTaskKey(index, task.slotKey)) === 'done')
    if (!allDone) break
    index += 1
  }
  return index
}

function isTerminal(phase: FormationPhase): boolean {
  return phase === 'won' || phase === 'lost' || phase === 'ended'
}

export function dispatchableTasks(
  state: FormationMachineSnapshot,
  steps: readonly FormationStep[],
  slots: readonly FormationSlot[],
  options: { maxRework: number; task: string },
): DispatchableTask[] {
  if (state.paused || isTerminal(state.phase)) return []
  const out: DispatchableTask[] = []
  if (state.phase === 'briefing') {
    for (const slot of slots) {
      if (slot.role !== 'scout') continue
      const key = briefingTaskKey(slot.key)
      const status = statusOf(state.tasks, key)
      if (status !== 'pending' && status !== 'failed') continue
      out.push({
        key,
        slotKey: slot.key,
        target: slot.target,
        name: slot.name,
        role: 'scout',
        stepIndex: -1,
        what: 'Scout the codebase for the formation briefing and report findings without modifying files: ' + options.task,
        status,
        reworks: state.reworks[slot.key] ?? 0,
        parallel: true,
      })
    }
    return out
  }
  const step = steps[state.currentStepIndex]
  if (step === undefined) return []
  for (const spec of step.tasks) {
    const slot = slots.find(candidate => candidate.key === spec.slotKey)
    if (slot === undefined) continue
    const key = stepTaskKey(step.index, spec.slotKey)
    const status = statusOf(state.tasks, key)
    const reworks = state.reworks[slot.key] ?? 0
    const allowed = status === 'pending' || (status === 'failed' && reworks <= options.maxRework)
    if (!allowed) continue
    out.push({
      key,
      slotKey: slot.key,
      target: slot.target,
      name: slot.name,
      role: slot.role,
      stepIndex: step.index,
      what: spec.what,
      ...(spec.area === undefined ? {} : { area: spec.area }),
      status,
      reworks,
      parallel: step.parallel,
    })
  }
  return out
}

export type MachineTransition =
  | { value: { state: FormationMachineSnapshot; claimed: DispatchableTask[] } }
  | { error: 'formation-paused' | 'formation-gate'; reason: string }

export function claimDispatch(
  state: FormationMachineSnapshot,
  steps: readonly FormationStep[],
  slots: readonly FormationSlot[],
  slotKeys: readonly string[],
  options: { maxRework: number; task: string },
): MachineTransition {
  if (!Array.isArray(slotKeys) || slotKeys.length === 0) {
    return { error: 'formation-gate', reason: 'name at least one slotKey to dispatch' }
  }
  if (new Set(slotKeys).size !== slotKeys.length) {
    return { error: 'formation-gate', reason: 'slotKeys must not repeat within one dispatch claim' }
  }
  if (state.paused) {
    return { error: 'formation-paused', reason: 'the formation operation is paused (' + (state.pauseReason ?? 'budget') + '); wait for the user decision or resume it' }
  }
  if (isTerminal(state.phase)) {
    return { error: 'formation-gate', reason: 'the formation operation is already ' + state.phase + ' and cannot dispatch more work' }
  }
  const allowed = dispatchableTasks(state, steps, slots, options)
  const allowedBySlot = new Map(allowed.map(item => [item.slotKey, item]))
  const claimed: DispatchableTask[] = []
  for (const slotKey of slotKeys) {
    const hit = allowedBySlot.get(slotKey)
    if (hit === undefined) {
      const reason = state.phase === 'briefing'
        ? 'briefing awaits human confirmation: only scout slots may start before the user confirms the briefing (slot ' + slotKey + ')'
        : 'slot ' + slotKey + ' is not dispatchable in step ' + String(state.currentStepIndex) + ' (finish and check the current step first, or check its rework budget)'
      return { error: 'formation-gate', reason }
    }
    claimed.push(hit)
  }
  const tasks = { ...state.tasks }
  for (const item of claimed) tasks[item.key] = { status: 'started' }
  return {
    value: {
      state: {
        ...state,
        currentStepIndex: computeCurrentStepIndex(steps, tasks, state.currentStepIndex),
        tasks,
      },
      claimed,
    },
  }
}

export interface FormationReportItem {
  readonly slotKey: string
  readonly ok: boolean
  readonly summary?: string
  readonly stepIndex?: number
}

function resolveReportKey(
  state: FormationMachineSnapshot,
  slot: FormationSlot,
  report: FormationReportItem,
): { key?: string; reason?: string } {
  if (report.stepIndex !== undefined) {
    const explicitKey = report.stepIndex < 0 ? briefingTaskKey(slot.key) : stepTaskKey(report.stepIndex, slot.key)
    if (statusOf(state.tasks, explicitKey) !== 'started') {
      return { reason: 'task for slot ' + slot.key + ' at the named step is not currently started' }
    }
    return { key: explicitKey }
  }
  const suffix = ':' + slot.key
  const startedKeys = Object.keys(state.tasks).filter(key =>
    (key === briefingTaskKey(slot.key) || key.endsWith(suffix)) && state.tasks[key]?.status === 'started',
  )
  if (startedKeys.length === 1) return { key: startedKeys[0] as string }
  if (startedKeys.length === 0) return { reason: 'slot ' + slot.key + ' has no started task to report; claim it with action start first' }
  return { reason: 'slot ' + slot.key + ' has several started tasks; pass stepIndex to name the one you are reporting' }
}

export function reportTasks(
  state: FormationMachineSnapshot,
  steps: readonly FormationStep[],
  slots: readonly FormationSlot[],
  reports: readonly FormationReportItem[],
  maxRework: number,
):
  | { value: { state: FormationMachineSnapshot; failures: FormationReportItem[]; allStepsDone: boolean; needsUser: boolean; exhaustedSlots: string[] } }
  | { error: 'formation-gate' | 'formation-paused'; reason: string } {
  if (!Array.isArray(reports) || reports.length === 0) {
    return { error: 'formation-gate', reason: 'reports must list at least one finished task' }
  }
  if (isTerminal(state.phase)) {
    return { error: 'formation-gate', reason: 'the formation operation is already ' + state.phase }
  }
  const tasks = { ...state.tasks }
  const reworks = { ...state.reworks }
  const failures: FormationReportItem[] = []
  for (const report of reports) {
    const slot = slots.find(candidate => candidate.key === report.slotKey)
    if (slot === undefined) return { error: 'formation-gate', reason: 'unknown slotKey ' + String(report.slotKey) }
    const resolved = resolveReportKey(state, slot, report)
    if (resolved.key === undefined) return { error: 'formation-gate', reason: resolved.reason ?? 'invalid report target' }
    const summary = typeof report.summary === 'string' && report.summary.trim() !== '' ? report.summary.trim().slice(0, SUMMARY_MAX) : undefined
    tasks[resolved.key] = report.ok
      ? { status: 'done', ...(summary === undefined ? {} : { summary }) }
      : { status: 'failed', ...(summary === undefined ? {} : { summary }) }
    if (!report.ok) {
      reworks[slot.key] = (reworks[slot.key] ?? 0) + 1
      failures.push(report)
    }
  }
  const currentStepIndex = state.phase === 'battle' ? computeCurrentStepIndex(steps, tasks, state.currentStepIndex) : state.currentStepIndex
  const nextState: FormationMachineSnapshot = {
    ...state,
    currentStepIndex,
    tasks,
    reworks,
  }
  const exhaustedSlots = state.phase !== 'battle'
    ? []
    : (steps[currentStepIndex]?.tasks ?? [])
        .filter(spec => statusOf(tasks, stepTaskKey(currentStepIndex, spec.slotKey)) === 'failed' && (reworks[spec.slotKey] ?? 0) > maxRework)
        .map(spec => spec.slotKey)
  return {
    value: {
      state: nextState,
      failures,
      allStepsDone: state.phase === 'battle' && currentStepIndex >= steps.length,
      needsUser: exhaustedSlots.length > 0,
      exhaustedSlots,
    },
  }
}

export function applyBriefingGo(state: FormationMachineSnapshot): FormationMachineSnapshot {
  if (state.phase !== 'briefing') return state
  return { ...state, phase: 'battle' }
}

export function applyPause(state: FormationMachineSnapshot, paused: boolean, reason?: 'budget' | 'user'): FormationMachineSnapshot {
  if (isTerminal(state.phase)) return state
  if (!paused) return { phase: state.phase, paused: false, currentStepIndex: state.currentStepIndex, tasks: { ...state.tasks }, reworks: { ...state.reworks } }
  return { ...state, paused: true, ...(reason === undefined ? {} : { pauseReason: reason }) }
}

export function applyFinish(state: FormationMachineSnapshot, phase: 'won' | 'lost' | 'ended'): FormationMachineSnapshot {
  return { phase, paused: false, currentStepIndex: state.currentStepIndex, tasks: { ...state.tasks }, reworks: { ...state.reworks } }
}

export function evaluateDebriefOutcome(
  objectiveCount: number,
  runs: ReadonlyArray<{ ok: boolean }>,
  signoff?: boolean,
): boolean {
  if (objectiveCount > 0) return runs.length === objectiveCount && runs.every(run => run.ok)
  return signoff === true
}
