import { LESSON_TEXT_MAX, type FormationLesson, type FormationPlan, type SquadObjective } from './formation.ts'

export interface FormationBriefingInput {
  readonly opId: string
  readonly squadName: string
  readonly plan: FormationPlan
  readonly task: string
  readonly workspaceRoot: string
  readonly objectives: readonly SquadObjective[]
  readonly budgetCny?: number
  readonly budgetTokens?: number
  readonly budgetUnmeasurable?: boolean
  readonly maxRework: number
  readonly confirmBriefing: boolean
  readonly lessons: readonly FormationLesson[]
  readonly privateSkills?: readonly string[]
}

export interface ObjectiveRunSummary {
  readonly command: string
  readonly dir?: string
  readonly ok: boolean
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly durationMs: number
  readonly tail: string
}

function inline(value: string): string {
  return value.replace(/\s+/gu, ' ').trim()
}

export function objectiveLine(objective: Pick<SquadObjective, 'command' | 'dir'>): string {
  return objective.dir === undefined || objective.dir === '' ? objective.command : '(cd ' + objective.dir + ' && ' + objective.command + ')'
}

export function lessonFromObjectiveFailure(run: ObjectiveRunSummary): string {
  const lines = run.tail.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '').slice(-3).join(' | ')
  const cause = run.timedOut ? 'timed out' : 'exited with code ' + String(run.exitCode)
  const raw = 'Objective ' + objectiveLine(run) + ' ' + cause + (lines === '' ? '' : ': ' + lines)
  const clean = inline(raw)
  return clean.length <= LESSON_TEXT_MAX ? clean : clean.slice(0, LESSON_TEXT_MAX - 3) + '...'
}

function budgetSummary(input: FormationBriefingInput): string {
  const parts: string[] = []
  if (input.budgetCny !== undefined) parts.push('CNY ' + String(input.budgetCny))
  if (input.budgetTokens !== undefined) parts.push(String(input.budgetTokens) + ' tokens')
  if (parts.length === 0) return 'no budget cap set'
  const base = parts.join(' and ')
  return input.budgetUnmeasurable === true
    ? base + ' (dsh-usage budget service is not mounted right now: budget spend cannot be measured until it is available)'
    : base + ' (going over budget pauses the squad and asks the user via Unified Ask)'
}

export function buildFormationBriefing(input: FormationBriefingInput): string {
  const { plan } = input
  const engineers = plan.slots.filter(slot => slot.role === 'engineer')
  const firstEngineerKind = engineers[0]?.agentKind ?? 'none'
  const reviewerSlot = plan.slots.find(slot => slot.role === 'reviewer')
  const roster = plan.slots.map((slot) => {
    const runtime = slot.runtime === 'harness'
      ? 'harness ' + (slot.harness ?? slot.target)
      : 'DSH session' + (slot.preset === undefined ? '' : ' preset ' + slot.preset) + (slot.model === undefined ? '' : ' model ' + slot.model)
    const lessons = input.lessons.filter(lesson => lesson.target === undefined || lesson.target === slot.target).slice(-3).map(lesson => lesson.text)
    const carry = lessons.length > 0 ? ' | carries: ' + lessons.map(item => 'lesson: ' + inline(item)).join(' / ') : ''
    const area = slot.area === undefined ? '' : ' | area "' + inline(slot.area) + '"'
    return '- ' + slot.key + ' (' + slot.name + ') | role ' + slot.role + ' | target "' + slot.target + '" via agents_delegate | ' + runtime + ' | agentKind ' + slot.agentKind + area + carry
  }).join('\n')

  const standingRules = [
    plan.formation === 'race'
      ? 'Every engineer works in its own git worktree (git worktree add <sibling-dir> -b formation/' + input.opId.slice(0, 8) + '/<slotKey>), never in the shared checkout; the reviewer compares branches and you land only the winning branch.'
      : null,
    'Nobody pushes to main; land branches only after objectives are green.',
    'Budget: ' + budgetSummary(input) + '.',
    'A slot may be sent back for rework at most ' + String(input.maxRework) + ' times after failed reports; once that is exhausted, ask the user instead of looping.',
    'Ask the user only for briefing, budget, rework-budget exhaustion, or decisions only they can make; otherwise decide and keep moving.',
  ].filter((rule): rule is string => rule !== null)

  const steps = plan.steps.map((step) => {
    const label = (step.parallel ? 'parallel: ' : '') + step.tasks.map(task => task.slotKey).join(', ')
    return String(step.index + 1) + '. [' + step.kind + '] ' + step.title + ' (' + label + ')'
  }).join('\n')

  const objectives = input.objectives.length > 0
    ? input.objectives.map(item => '- `' + objectiveLine(item) + '`').join('\n')
    : '- none set: reviewer signoff is the objective (squad_formation_debrief with signoff: true).'

  const workflow = [
    'Plan file: the plan is already recorded on the Host in operation ' + input.opId + '. Read state anytime with squad_formation_status.',
    input.confirmBriefing
      ? 'Briefing gate: briefing must be confirmed by the human user through the Unified Ask. Until you receive the Host message confirming the briefing, do not start engineers; only scout slots (if listed) may be claimed. Never bypass confirmation yourself.'
      : 'Briefing confirmation was explicitly waived by the caller; battle phase is already open.',
    'Rounds: call squad_formation_step with action "next" to list allowed slots for the current step, then action "start" with slotKeys to gate-claim them. Start each claimed DSH target with agents_delegate({ target, prompt }) (or a harness target handle); never start an engineer that squad_formation_step refused.',
    'Report and rework: report finished work with squad_formation_step action "report" and reports [{ slotKey, ok, summary }]. On failure, send back with send_message (or re-claim after failure) and record action "lesson" with text and optional target so the mistake is not repeated.',
    'Budget pause: if the Host pauses this operation over budget, stop claiming slots and wait for the Host message carrying the user budget decision (raised budget or ended operation).',
    'Debrief: when all steps are done, call squad_formation_debrief. It really executes every objective command inside the workspace; only all-green objectives win (or reviewer signoff when no objectives exist). Failures stay active and return output tails plus lessons for rework.',
  ]

  const lines = [
    '<squad-formation id="' + input.opId + '">',
    'You command the squad "' + input.squadName + '" (formation: ' + plan.formation + ') in ' + input.workspaceRoot + '.',
    '',
    'Task: ' + input.task,
    '',
    'Reviewer cross-check: first engineer agentKind ' + firstEngineerKind + ', reviewer agentKind ' + (reviewerSlot?.agentKind ?? 'none') + ' (different agent: ' + (plan.reviewerHeterogeneous ? 'yes' : 'no — only one agent kind was available or explicit pin matched') + ').',
    '',
    'Squad slots:',
    roster,
    '',
    'Formation play — ' + plan.play,
    '',
    'Steps (enforced by squad_formation_step):',
    steps,
    '',
    'How this operation runs:',
    ...workflow.map((item, index) => String(index + 1) + '. ' + item),
    '',
    'Standing orders:',
    ...standingRules.map(rule => '- ' + rule),
    '',
    'Objectives — the operation is won only when these pass in a real debrief run:',
    objectives,
  ]
  if (input.privateSkills !== undefined && input.privateSkills.length > 0) {
    lines.push(
      '',
      'Private skills: ' + input.privateSkills.join(', ') + ' (stored in dsh-agents private skill directory and scoped only to this operation; load with the skill tool if available — never installed into shared ~/.agents/skills).',
    )
  }
  lines.push('</squad-formation>')
  return lines.join('\n')
}

export function buildFormationHostMessage(opId: string, lines: readonly string[]): string {
  return '<squad-formation id="' + opId + '">\n' + lines.join('\n') + '\n</squad-formation>'
}

export function buildDebriefText(
  opId: string,
  won: boolean,
  objectiveCount: number,
  runs: readonly ObjectiveRunSummary[],
  signoff?: boolean,
): string {
  let head: string
  if (won && objectiveCount > 0) head = 'Formation operation ' + opId + ' won: all ' + String(objectiveCount) + ' objectives passed in real execution.'
  else if (won) head = 'Formation operation ' + opId + ' won by reviewer signoff (no objectives set).'
  else if (objectiveCount === 0) head = 'Formation operation ' + opId + ' is not won: no objectives are set and reviewer signoff was not given.'
  else head = 'Formation operation ' + opId + ': ' + String(runs.filter(run => !run.ok).length) + ' of ' + String(objectiveCount) + ' objectives failed; the operation stays active.'

  const rows = runs.map(run => {
    const state = run.ok ? 'PASS' : 'FAIL'
    const detail = run.ok ? '' : run.timedOut ? ' (timed out)' : ' (exit ' + String(run.exitCode) + ')'
    return state + ' ' + objectiveLine(run) + detail + ' · ' + String(Math.round(run.durationMs / 1000)) + 's'
  })
  const tails = runs.filter(run => !run.ok).map(run => '--- ' + objectiveLine(run) + ' ---\n' + run.tail)
  const tailAdvice = !won && runs.some(run => !run.ok) ? 'Send each failure back to its owner with the lesson, then call squad_formation_debrief again.' : ''
  return [head, rows.join('\n'), ...tails, signoff !== undefined && objectiveCount === 0 ? 'Reviewer signoff: ' + (signoff ? 'given' : 'not given') : '', tailAdvice]
    .filter(part => part !== '')
    .join('\n\n')
}
