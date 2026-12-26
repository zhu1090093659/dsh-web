export const SQUAD_FORMATIONS = ['relay', 'pincer', 'race', 'cover'] as const

export type SquadFormation = (typeof SQUAD_FORMATIONS)[number]
export type FormationRole = 'engineer' | 'reviewer' | 'scout'

export const OBJECTIVE_MAX_COUNT = 32
export const OBJECTIVE_COMMAND_MAX_LENGTH = 500
export const OBJECTIVE_DIR_MAX_LENGTH = 240
export const AREA_MAX_LENGTH = 200
export const FORMATION_MAX_CANDIDATES = 64
export const FORMATION_MAX_ENGINEERS = 8
export const FORMATION_GOAL_MAX_LENGTH = 4_000
export const FORMATION_BUDGET_CNY_MAX = 1_000_000
export const FORMATION_BUDGET_TOKENS_MAX = 1_000_000_000
export const FORMATION_MAX_REWORK_LIMIT = 10
export const DEFAULT_FORMATION_MAX_REWORK = 3
export const FORMATION_DEFAULT_TIMEOUT_MS = 120_000
export const FORMATION_MIN_TIMEOUT_MS = 1_000
export const FORMATION_MAX_TIMEOUT_MS = 600_000
export const LESSON_TEXT_MAX = 500
export const MAX_LESSONS_PER_OPERATION = 100
export const MAX_FORMATION_OPERATIONS = 100

export interface FormationPreset {
  readonly id: SquadFormation
  readonly label: string
  readonly play: string
  readonly parallel: boolean
  readonly worktrees: boolean
  readonly stepReview: boolean
  readonly defaultEngineerCount: number
}

export const FORMATION_PRESETS: Readonly<Record<SquadFormation, FormationPreset>> = {
  relay: {
    id: 'relay',
    label: 'Relay',
    play: 'Relay: one engineer at a time. Each starts when the one before has finished and been checked; hand the next one what the last one left.',
    parallel: false,
    worktrees: false,
    stepReview: true,
    defaultEngineerCount: 3,
  },
  pincer: {
    id: 'pincer',
    label: 'Pincer',
    play: 'Pincer: split the task by area and start every engineer at once, each on its own area. When they are all done, the reviewer checks the whole.',
    parallel: true,
    worktrees: false,
    stepReview: true,
    defaultEngineerCount: 3,
  },
  race: {
    id: 'race',
    label: 'Race',
    play: 'Race: give every engineer the same task at once, each in its own worktree. When they are done, the reviewer compares the attempts and you keep the best one.',
    parallel: true,
    worktrees: true,
    stepReview: true,
    defaultEngineerCount: 3,
  },
  cover: {
    id: 'cover',
    label: 'Cover',
    play: 'Cover: the engineer does one step, the reviewer checks it, then the next step. Never two steps unchecked.',
    parallel: false,
    worktrees: false,
    stepReview: true,
    defaultEngineerCount: 1,
  },
}

export function isSquadFormation(value: unknown): value is SquadFormation {
  return typeof value === 'string' && (SQUAD_FORMATIONS as readonly string[]).includes(value)
}

export function listFormationPresets(): readonly FormationPreset[] {
  return SQUAD_FORMATIONS.map(id => FORMATION_PRESETS[id])
}

export interface SquadObjective {
  readonly command: string
  readonly dir?: string
}

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}

export function objectiveDirReason(dir: unknown): string | undefined {
  if (dir === undefined) return undefined
  if (typeof dir !== 'string') return 'objective dir must be text'
  const trimmed = dir.trim()
  if (trimmed === '') return undefined
  if (trimmed.length > OBJECTIVE_DIR_MAX_LENGTH) return 'objective dir exceeds ' + String(OBJECTIVE_DIR_MAX_LENGTH) + ' characters'
  if (hasControlChars(trimmed) || trimmed.includes('\r') || trimmed.includes('\n')) return 'objective dir must not contain control characters or newlines'
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) return 'objective dir must be relative to the workspace root'
  if (trimmed.split(/[\\/]+/).some(segment => segment === '..')) return 'objective dir must not contain .. segments'
  return undefined
}

export function gateSquadObjectives(value: unknown): { value: SquadObjective[] } | { reason: string } {
  if (value === undefined) return { value: [] }
  if (!Array.isArray(value)) return { reason: 'objectives must be an array of { command, dir? }' }
  if (value.length > OBJECTIVE_MAX_COUNT) return { reason: 'objectives exceed the cap of ' + String(OBJECTIVE_MAX_COUNT) }
  const out: SquadObjective[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return { reason: 'each objective must be an object with command and optional dir' }
    const row = item as Record<string, unknown>
    for (const key of Object.keys(row)) {
      if (key !== 'command' && key !== 'dir') return { reason: 'objective carries unknown field ' + key }
    }
    if (typeof row.command !== 'string' || row.command.trim() === '' || row.command.length > OBJECTIVE_COMMAND_MAX_LENGTH || row.command.includes('\u0000')) {
      return { reason: 'objective command must be non-blank text of at most ' + String(OBJECTIVE_COMMAND_MAX_LENGTH) + ' characters' }
    }
    const dirReason = objectiveDirReason(row.dir)
    if (dirReason !== undefined) return { reason: dirReason }
    const dir = typeof row.dir === 'string' && row.dir.trim() !== '' ? row.dir.trim().replace(/[\\/]+$/, '') : undefined
    out.push({ command: row.command.trim(), ...(dir === undefined ? {} : { dir }) })
  }
  return { value: out }
}

export interface FormationCandidate {
  readonly target: string
  readonly name: string
  readonly runtime: 'dsh' | 'harness'
  readonly harness?: string
  readonly adapter?: string
  readonly preset?: string
  readonly model?: string
  readonly area?: string
  readonly brief?: string
}

export interface FormationLesson {
  readonly text: string
  readonly at: number
  readonly opId: string
  readonly target?: string
}

export interface FormationSlot {
  readonly key: string
  readonly target: string
  readonly name: string
  readonly role: FormationRole
  readonly runtime: 'dsh' | 'harness'
  readonly agentKind: string
  readonly harness?: string
  readonly preset?: string
  readonly model?: string
  readonly area?: string
  readonly brief?: string
}

export interface FormationTaskSpec {
  readonly slotKey: string
  readonly role: FormationRole
  readonly what: string
  readonly area?: string
}

export interface FormationStep {
  readonly index: number
  readonly kind: 'work' | 'review'
  readonly title: string
  readonly parallel: boolean
  readonly tasks: readonly FormationTaskSpec[]
}

export interface FormationPlan {
  readonly formation: SquadFormation
  readonly play: string
  readonly slots: readonly FormationSlot[]
  readonly steps: readonly FormationStep[]
  readonly reviewerHeterogeneous: boolean
  readonly reviewerSeparateMember: boolean
}

export interface PlanFormationInput {
  readonly formation: string
  readonly candidates: readonly FormationCandidate[]
  readonly task: string
  readonly engineerTargets?: readonly string[]
  readonly engineerCount?: number
  readonly reviewerTarget?: string
  readonly scoutTarget?: string
  readonly areas?: readonly string[]
  readonly objectives?: readonly SquadObjective[]
}

export function formationAgentKind(candidate: Pick<FormationCandidate, 'runtime' | 'adapter' | 'harness' | 'target'>): string {
  if (candidate.runtime === 'harness') return 'harness:' + (candidate.adapter ?? candidate.harness ?? candidate.target)
  return 'dsh'
}

function dshAgentKey(candidate: FormationCandidate): string {
  return candidate.model?.trim() || candidate.preset?.trim() || 'dsh-default'
}

export function sameFormationAgent(a: FormationCandidate, b: FormationCandidate): boolean {
  const kindA = formationAgentKind(a)
  if (kindA !== formationAgentKind(b)) return false
  if (a.runtime === 'harness') return true
  return dshAgentKey(a) === dshAgentKey(b)
}

function findCandidate(candidates: readonly FormationCandidate[], ref: string | undefined): FormationCandidate | undefined {
  if (ref === undefined) return undefined
  const needle = ref.trim()
  if (needle === '') return undefined
  return candidates.find(candidate => candidate.target === needle) ?? candidates.find(candidate => candidate.name === needle)
}

function slotFromCandidate(key: string, role: FormationRole, candidate: FormationCandidate, nameOverride?: string, area?: string): FormationSlot {
  return {
    key,
    target: candidate.target,
    name: nameOverride ?? candidate.name,
    role,
    runtime: candidate.runtime,
    agentKind: formationAgentKind(candidate),
    ...(candidate.harness === undefined ? {} : { harness: candidate.harness }),
    ...(candidate.preset === undefined ? {} : { preset: candidate.preset }),
    ...(candidate.model === undefined ? {} : { model: candidate.model }),
    ...(area === undefined ? {} : { area }),
    ...(candidate.brief === undefined ? {} : { brief: candidate.brief }),
  }
}

function cleanAreas(value: readonly string[] | undefined): { value?: string[]; reason?: string } {
  if (value === undefined) return {}
  if (!Array.isArray(value) || value.length === 0 || value.length > FORMATION_MAX_ENGINEERS * 2) {
    return { reason: 'areas must be a non-empty array of at most ' + String(FORMATION_MAX_ENGINEERS * 2) + ' entries' }
  }
  const out: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.trim() === '' || raw.trim().length > AREA_MAX_LENGTH) {
      return { reason: 'each area must be non-blank text of at most ' + String(AREA_MAX_LENGTH) + ' characters' }
    }
    const area = raw.trim()
    if (area.includes('\u0000') || area.includes('\r') || area.includes('\n')) return { reason: 'an area must not contain NUL or newline characters' }
    if (area.split(/[\\/]+/).some(segment => segment === '..')) return { reason: 'an area must not contain .. segments' }
    out.push(area)
  }
  if (new Set(out).size !== out.length) return { reason: 'pincer areas must be distinct so each partition has one owner' }
  return { value: out }
}

export function planFormation(input: PlanFormationInput): { value: FormationPlan } | { reason: string } {
  if (!isSquadFormation(input.formation)) return { reason: 'formation must be one of ' + SQUAD_FORMATIONS.join(', ') }
  const preset = FORMATION_PRESETS[input.formation]
  const task = typeof input.task === 'string' ? input.task.trim() : ''
  if (task === '' || task.length > FORMATION_GOAL_MAX_LENGTH) {
    return { reason: 'formation task must be non-blank text of at most ' + String(FORMATION_GOAL_MAX_LENGTH) + ' characters' }
  }
  if (!Array.isArray(input.candidates) || input.candidates.length === 0 || input.candidates.length > FORMATION_MAX_CANDIDATES) {
    return { reason: 'a formation needs between 1 and ' + String(FORMATION_MAX_CANDIDATES) + ' member or harness candidates' }
  }
  const candidates = input.candidates
  for (const candidate of candidates) {
    if (typeof candidate.target !== 'string' || candidate.target.trim() === '') return { reason: 'every candidate needs a non-blank target' }
  }

  const scoutCandidate = findCandidate(candidates, input.scoutTarget)
  if (input.scoutTarget !== undefined && scoutCandidate === undefined) return { reason: 'scout target does not match a candidate: ' + input.scoutTarget }
  const explicitReviewer = findCandidate(candidates, input.reviewerTarget)
  if (input.reviewerTarget !== undefined && explicitReviewer === undefined) return { reason: 'reviewer target does not match a candidate: ' + input.reviewerTarget }

  let chosenEngineers: FormationCandidate[] = []
  if (input.engineerTargets !== undefined) {
    if (!Array.isArray(input.engineerTargets) || input.engineerTargets.length === 0 || input.engineerTargets.length > FORMATION_MAX_ENGINEERS) {
      return { reason: 'engineerTargets must hold between 1 and ' + String(FORMATION_MAX_ENGINEERS) + ' targets' }
    }
    for (const ref of input.engineerTargets) {
      const found = findCandidate(candidates, ref)
      if (found === undefined) return { reason: 'engineer target does not match a candidate: ' + String(ref) }
      chosenEngineers.push(found)
    }
  } else {
    const excluded = new Set<string>()
    if (explicitReviewer !== undefined) excluded.add(explicitReviewer.target)
    if (scoutCandidate !== undefined) excluded.add(scoutCandidate.target)
    const pool = candidates.filter(candidate => !excluded.has(candidate.target))
    if (pool.length === 0) return { reason: 'no engineer candidate remains after excluding the designated reviewer and scout' }
    let count: number
    if (input.engineerCount !== undefined) {
      if (!Number.isInteger(input.engineerCount) || input.engineerCount < 1 || input.engineerCount > FORMATION_MAX_ENGINEERS) {
        return { reason: 'engineerCount must be a whole number between 1 and ' + String(FORMATION_MAX_ENGINEERS) }
      }
      count = input.engineerCount
    } else if (input.formation === 'pincer' && input.areas !== undefined) {
      count = Math.min(input.areas.length, pool.length)
    } else {
      count = Math.min(preset.defaultEngineerCount, pool.length)
    }
    chosenEngineers = Array.from({ length: count }, (_, index) => pool[index % pool.length] as FormationCandidate)
  }

  const firstEngineer = chosenEngineers[0] as FormationCandidate
  const usedTargets = new Set<string>(chosenEngineers.map(candidate => candidate.target))
  if (scoutCandidate !== undefined) usedTargets.add(scoutCandidate.target)
  const unusedPool = candidates.filter(candidate => !usedTargets.has(candidate.target))

  let reviewerCandidate: FormationCandidate
  if (explicitReviewer !== undefined) {
    reviewerCandidate = explicitReviewer
  } else {
    const heteroUnused = unusedPool.find(candidate => !sameFormationAgent(candidate, firstEngineer))
    const heteroAny = candidates.find(candidate => !sameFormationAgent(candidate, firstEngineer))
    reviewerCandidate = heteroUnused ?? heteroAny ?? unusedPool[0] ?? firstEngineer
  }

  let areaList = cleanAreas(input.areas)
  if (areaList.reason !== undefined) return { reason: areaList.reason }
  let areas = areaList.value
  if (areas === undefined && input.formation === 'pincer' && input.objectives !== undefined) {
    const fromObjectives = [...new Set(input.objectives.map(item => item.dir).filter((dir): dir is string => typeof dir === 'string' && dir.trim() !== ''))]
    if (fromObjectives.length > 0) areas = fromObjectives
  }

  const slots: FormationSlot[] = []
  if (scoutCandidate !== undefined) slots.push(slotFromCandidate('scout', 'scout', scoutCandidate))
  const nameCounts = new Map<string, number>()
  const engineerSlots: FormationSlot[] = chosenEngineers.map((candidate, index) => {
    const seen = (nameCounts.get(candidate.target) ?? 0) + 1
    nameCounts.set(candidate.target, seen)
    const label = seen === 1 ? candidate.name : candidate.name + ' #' + String(seen)
    const area = input.formation === 'pincer' ? (areas?.[index] ?? candidate.area) : candidate.area
    const slot = slotFromCandidate('engineer-' + String(index + 1), 'engineer', candidate, label, area)
    slots.push(slot)
    return slot
  })
  const reviewerSlot = slotFromCandidate('reviewer', 'reviewer', reviewerCandidate)
  slots.push(reviewerSlot)

  const steps: FormationStep[] = []
  const pushStep = (kind: 'work' | 'review', title: string, parallel: boolean, tasks: FormationTaskSpec[]): void => {
    steps.push({ index: steps.length, kind, title, parallel, tasks })
  }
  if (input.formation === 'pincer') {
    pushStep('work', 'Pincer parallel areas', true, engineerSlots.map(slot => ({ slotKey: slot.key, role: 'engineer', what: task, ...(slot.area === undefined ? {} : { area: slot.area }) })))
    pushStep('review', 'Pincer whole review', false, [{ slotKey: reviewerSlot.key, role: 'reviewer', what: 'Review the combined result of every area against the task and objectives.' }])
  } else if (input.formation === 'race') {
    pushStep('work', 'Race independent attempts', true, engineerSlots.map(slot => ({ slotKey: slot.key, role: 'engineer', what: task })))
    pushStep('review', 'Race comparison and winner selection', false, [{ slotKey: reviewerSlot.key, role: 'reviewer', what: 'Compare the attempts in their isolated worktrees, run the objectives on the contender, and pick the best branch for the Lead to land.' }])
  } else {
    for (const [index, slot] of engineerSlots.entries()) {
      const label = input.formation === 'relay' ? 'Relay handoff ' : 'Cover step '
      pushStep('work', label + String(index + 1) + ': ' + slot.name, false, [{ slotKey: slot.key, role: 'engineer', what: task }])
      pushStep('review', 'Checked before next step after ' + slot.name, false, [{ slotKey: reviewerSlot.key, role: 'reviewer', what: 'Check the work from "' + slot.name + '" before the next engineer or step starts; report what passed and what must be reworked.' }])
    }
  }

  return {
    value: {
      formation: input.formation,
      play: preset.play,
      slots,
      steps,
      reviewerHeterogeneous: !sameFormationAgent(reviewerCandidate, firstEngineer),
      reviewerSeparateMember: reviewerCandidate.target !== firstEngineer.target,
    },
  }
}
