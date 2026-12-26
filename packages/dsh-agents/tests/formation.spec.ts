import { describe, expect, it } from 'vitest'
import {
  LESSON_TEXT_MAX,
  SQUAD_FORMATIONS,
  FORMATION_PRESETS,
  gateSquadObjectives,
  listFormationPresets,
  objectiveDirReason,
  planFormation,
  type FormationCandidate,
} from '../src/core/formation.ts'
import { evaluateDebriefOutcome } from '../src/core/formation-machine.ts'
import {
  buildDebriefText,
  buildFormationBriefing,
  buildFormationHostMessage,
  lessonFromObjectiveFailure,
  objectiveLine,
} from '../src/core/formation-briefing.ts'

const claude = (id: string): FormationCandidate => ({ target: id, name: id, runtime: 'harness', harness: id, adapter: 'claude' })
const codex = (id: string): FormationCandidate => ({ target: id, name: id, runtime: 'harness', harness: id, adapter: 'codex' })
const dsh = (id: string, model?: string): FormationCandidate => ({
  target: id,
  name: id,
  runtime: 'dsh',
  preset: 'standard',
  ...(model === undefined ? {} : { model }),
})

describe('formation presets and objectives', () => {
  it('operator gets the four declared formation presets with distinct plays', () => {
    // Given the preset registry, When the catalog is read, Then all four formations exist with their alma play semantics.
    const presets = listFormationPresets()
    expect(SQUAD_FORMATIONS).toEqual(['relay', 'pincer', 'race', 'cover'])
    expect(presets.map(item => item.id)).toEqual(['relay', 'pincer', 'race', 'cover'])
    expect(FORMATION_PRESETS.relay.parallel).toBe(false)
    expect(FORMATION_PRESETS.pincer.parallel).toBe(true)
    expect(FORMATION_PRESETS.race.worktrees).toBe(true)
    expect(FORMATION_PRESETS.race.parallel).toBe(true)
    expect(FORMATION_PRESETS.cover.play).toContain('Never two steps unchecked')
    expect(presets.every(item => item.play.length > 20)).toBe(true)
  })

  it('operator supplies safe relative objectives and traversal is refused', () => {
    // Given valid and escaping objective lists, When gated, Then only non-blank commands inside relative dirs pass.
    const ok = gateSquadObjectives([{ command: '  pnpm test  ' }, { command: 'pnpm typecheck', dir: 'packages/dsh-agents/' }])
    expect('value' in ok && ok.value).toEqual([{ command: 'pnpm test' }, { command: 'pnpm typecheck', dir: 'packages/dsh-agents' }])

    for (const bad of [
      [{ command: 'pnpm test', dir: '../outside' }],
      [{ command: 'pnpm test', dir: 'packages/../../etc' }],
      [{ command: 'pnpm test', dir: '/tmp' }],
      [{ command: 'pnpm test', dir: 'C:\\repo' }],
      [{ command: '   ' }],
      [{ command: 'pnpm test', extra: true }],
    ]) {
      const result = gateSquadObjectives(bad)
      expect('reason' in result).toBe(true)
    }
    expect(objectiveDirReason('packages/a')).toBeUndefined()
    expect(objectiveDirReason('..')).toContain('..')
    expect(gateSquadObjectives(undefined)).toEqual({ value: [] })
  })

  it('operator validates DSH or harness paths only as relative workspace children', () => {
    // Given Windows backslash traversal and absolute paths, When checked, Then objectiveDirReason flags them.
    expect(objectiveDirReason('packages\\..\\secret')).toContain('..')
    expect(objectiveDirReason('\\\\server\\share')).toBe('objective dir must be relative to the workspace root')
    expect(objectiveDirReason('')).toBeUndefined()
  })
})

describe('heterogeneous reviewer selection', () => {
  it('operator gets a reviewer on a different agent from the first engineer by default', () => {
    // Given claude and codex harness members plus DSH members, When planning without a reviewer pin, Then the reviewer differs from engineer one.
    const result = planFormation({
      formation: 'cover',
      candidates: [claude('eng-a'), claude('eng-b'), codex('rev-codex'), dsh('rev-dsh', 'deepseek/deepseek-chat')],
      task: 'Ship the feature',
      engineerTargets: ['eng-a'],
    })
    expect('value' in result).toBe(true)
    if (!('value' in result)) return
    const { plan } = { plan: result.value }
    const reviewer = plan.slots.find(slot => slot.role === 'reviewer')
    expect(reviewer?.target).toBe('rev-codex')
    expect(reviewer?.agentKind).toBe('harness:codex')
    expect(plan.reviewerHeterogeneous).toBe(true)
    expect(plan.reviewerSeparateMember).toBe(true)
  })

  it('operator skips same-agent unused candidates in favor of a cross-agent reviewer', () => {
    // Given two claude profiles and one codex profile with one engineer, When choosing default reviewer, Then codex wins over the second claude profile.
    const result = planFormation({
      formation: 'cover',
      candidates: [claude('a1'), claude('a2'), codex('b1')],
      task: 'Cross-check the parser',
    })
    expect('value' in result).toBe(true)
    if (!('value' in result)) return
    const reviewer = result.value.slots.find(slot => slot.role === 'reviewer')
    expect(reviewer?.target).toBe('b1')
    expect(result.value.reviewerHeterogeneous).toBe(true)
  })

  it('operator prefers a DSH reviewer over another claude reviewer when first engineer is claude', () => {
    // Given first engineer on claude harness and only DSH remaining as another agent kind, When picking default reviewer, Then DSH is chosen.
    const result = planFormation({
      formation: 'relay',
      candidates: [claude('eng'), claude('eng2'), dsh('dsh-a', 'anthropic/claude-x'), dsh('dsh-b', 'deepseek/deepseek-chat')],
      task: 'Relay task',
      engineerTargets: ['eng'],
    })
    expect('value' in result).toBe(true)
    if (!('value' in result)) return
    const reviewer = result.value.slots.find(slot => slot.role === 'reviewer')
    expect(reviewer?.target).toBe('dsh-a')
    expect(reviewer?.agentKind).toBe('dsh')
    expect(result.value.reviewerHeterogeneous).toBe(true)
  })

  it('member pool with only one agent kind reports non-heterogeneous fallback honestly', () => {
    // Given two DSH members with the same preset and no model pins, When planned, Then a separate reviewer is used but flagged non-heterogeneous.
    const result = planFormation({
      formation: 'cover',
      candidates: [dsh('one'), dsh('two')],
      task: 'Same agent pool',
    })
    expect('value' in result).toBe(true)
    if (!('value' in result)) return
    expect(result.value.slots.find(slot => slot.role === 'reviewer')?.target).toBe('two')
    expect(result.value.reviewerHeterogeneous).toBe(false)
    expect(result.value.reviewerSeparateMember).toBe(true)

    const solo = planFormation({ formation: 'cover', candidates: [dsh('solo')], task: 'Solo' })
    expect('value' in solo && solo.value.reviewerHeterogeneous).toBe(false)
    expect('value' in solo && solo.value.reviewerSeparateMember).toBe(false)
  })

  it('operator explicit reviewer pin is respected and different model pins count as heterogeneous DSH agents', () => {
    // Given explicit reviewer equal to engineer, When planned, Then explicit choice is kept; different model pins without explicit pin differ.
    const explicit = planFormation({
      formation: 'cover',
      candidates: [dsh('one', 'p/a'), dsh('two', 'p/a')],
      task: 'Explicit reviewer',
      engineerTargets: ['one'],
      reviewerTarget: 'one',
    })
    expect('value' in explicit && explicit.value.slots.find(s => s.role === 'reviewer')?.target).toBe('one')
    expect('value' in explicit && explicit.value.reviewerHeterogeneous).toBe(false)

    const models = planFormation({
      formation: 'cover',
      candidates: [dsh('one', 'provider-a/model-a'), dsh('two', 'provider-b/model-b')],
      task: 'Model diversity',
    })
    expect('value' in models && models.value.reviewerHeterogeneous).toBe(true)
    expect('value' in models && models.value.slots.find(s => s.role === 'reviewer')?.target).toBe('two')
  })
})

describe('formation plays and steps', () => {
  it('operator relay alternates one engineer then review before the next engineer', () => {
    // Given three engineers and a reviewer, When relay is planned, Then work and review alternate strictly and never run in parallel.
    const result = planFormation({
      formation: 'relay',
      candidates: [claude('e1'), claude('e2'), claude('e3'), codex('rev')],
      task: 'Relay build',
    })
    expect('value' in result).toBe(true)
    if (!('value' in result)) return
    const { steps } = result.value
    expect(steps.map(step => step.kind)).toEqual(['work', 'review', 'work', 'review', 'work', 'review'])
    expect(steps.every(step => !step.parallel && step.tasks.length === 1)).toBe(true)
    expect(steps[0]?.tasks[0]?.slotKey).toBe('engineer-1')
    expect(steps[2]?.tasks[0]?.slotKey).toBe('engineer-2')
    expect(result.value.reviewerHeterogeneous).toBe(true)
  })

  it('operator pincer partitions distinct areas in one parallel step then reviews the whole', () => {
    // Given areas and candidates, When pincer is planned, Then each area has one engineer in parallel and one final review.
    const result = planFormation({
      formation: 'pincer',
      candidates: [dsh('a'), dsh('b'), dsh('c')],
      task: 'Partitioned refactor',
      areas: ['packages/a', 'packages/b'],
    })
    expect('value' in result).toBe(true)
    if (!('value' in result)) return
    expect(result.value.steps).toHaveLength(2)
    const first = result.value.steps[0]
    expect(first?.parallel).toBe(true)
    expect(first?.tasks.map(task => task.area)).toEqual(['packages/a', 'packages/b'])
    expect(result.value.steps[1]?.kind).toBe('review')

    const dup = planFormation({
      formation: 'pincer',
      candidates: [dsh('a'), dsh('b')],
      task: 'Dup areas',
      areas: ['packages/a', 'packages/a'],
    })
    expect('reason' in dup).toBe(true)

    const fromObjectives = planFormation({
      formation: 'pincer',
      candidates: [dsh('a'), dsh('b')],
      task: 'Auto areas from objectives',
      objectives: [{ command: 'pnpm test', dir: 'packages/x' }, { command: 'pnpm test', dir: 'packages/y' }],
    })
    expect('value' in fromObjectives && fromObjectives.value.steps[0]?.tasks.map(t => t.area)).toEqual(['packages/x', 'packages/y'])
  })

  it('operator race gives the same task to parallel attempts and requests independent worktrees', () => {
    // Given one candidate and engineerCount 3, When race is planned, Then three labelled slots share the exact task; a two-agent pool also yields a cross-agent reviewer.
    const result = planFormation({
      formation: 'race',
      candidates: [claude('solo')],
      task: 'Same race prompt',
      engineerCount: 3,
    })
    expect('value' in result).toBe(true)
    if (!('value' in result)) return
    const engSlots = result.value.slots.filter(slot => slot.role === 'engineer')
    expect(engSlots.map(slot => slot.key)).toEqual(['engineer-1', 'engineer-2', 'engineer-3'])
    expect(new Set(engSlots.map(slot => slot.name)).size).toBe(3)
    const first = result.value.steps[0]
    expect(first?.parallel).toBe(true)
    expect(first?.tasks.map(task => task.what)).toEqual(['Same race prompt', 'Same race prompt', 'Same race prompt'])
    expect(FORMATION_PRESETS.race.worktrees).toBe(true)
    expect(result.value.reviewerHeterogeneous).toBe(false)

    const mixed = planFormation({
      formation: 'race',
      candidates: [claude('solo'), codex('c2')],
      task: 'Same race prompt',
      engineerCount: 3,
    })
    expect('value' in mixed && mixed.value.reviewerHeterogeneous).toBe(true)
    expect('value' in mixed && mixed.value.slots.find(s => s.role === 'reviewer')?.target).toBe('c2')
  })

  it('operator cover never places two work steps without an intervening review', () => {
    // Given two engineers in cover, When steps are built, Then every work step is immediately followed by a review step.
    const result = planFormation({
      formation: 'cover',
      candidates: [claude('e1'), claude('e2'), codex('rev')],
      task: 'Checked cover',
      engineerTargets: ['e1', 'e2'],
    })
    expect('value' in result).toBe(true)
    if (!('value' in result)) return
    expect(result.value.steps.map(step => step.kind)).toEqual(['work', 'review', 'work', 'review'])
    expect(result.value.steps.filter(step => step.kind === 'review').every(step => step.tasks[0]?.role === 'reviewer')).toBe(true)
  })
})

describe('briefing, debrief and lesson rendering', () => {
  it('operator briefing carries play, lessons, objectives, budget rule and private skill names', () => {
    // Given a plan with prior lessons and budget, When briefing text is rendered, Then the Lead sees every gate and lesson.
    const planResult = planFormation({
      formation: 'cover',
      candidates: [claude('e1'), codex('r1')],
      task: 'Build it',
    })
    if (!('value' in planResult)) throw new Error('plan failed')
    const text = buildFormationBriefing({
      opId: 'op-123456789',
      squadName: 'Alpha',
      plan: planResult.value,
      task: 'Build it',
      workspaceRoot: '/repo',
      objectives: [{ command: 'pnpm test', dir: 'packages/a' }],
      budgetCny: 50,
      maxRework: 3,
      confirmBriefing: true,
      lessons: [{ text: 'Do not skip boundary checks', at: 100, opId: 'prev' }],
      privateSkills: ['formation-cover'],
    })
    expect(text.startsWith('<squad-formation id="op-123456789">')).toBe(true)
    expect(text).toContain('lesson: Do not skip boundary checks')
    expect(text).toContain('(cd packages/a && pnpm test)')
    expect(text).toContain('CNY 50')
    expect(text).toContain('formation-cover')
    expect(text).toContain('different agent: yes')
    expect(buildFormationHostMessage('op-1', ['hello', 'world'])).toBe('<squad-formation id="op-1">\nhello\nworld\n</squad-formation>')
  })

  it('operator debrief passes only all-green real runs or reviewer signoff with zero objectives', () => {
    // Given combinations of objective counts, runs and signoff, When evaluated, Then only alma win rules pass.
    expect(evaluateDebriefOutcome(2, [{ ok: true }, { ok: true }])).toBe(true)
    expect(evaluateDebriefOutcome(2, [{ ok: true }, { ok: false }], true)).toBe(false)
    expect(evaluateDebriefOutcome(2, [{ ok: true }], true)).toBe(false)
    expect(evaluateDebriefOutcome(0, [], true)).toBe(true)
    expect(evaluateDebriefOutcome(0, [], false)).toBe(false)
    expect(evaluateDebriefOutcome(0, [])).toBe(false)
  })

  it('operator failure lessons and debrief text stay bounded and free of emoji', () => {
    // Given a failing run with long multiline output, When lesson and debrief text are rendered, Then bounds hold and ASCII labels are used.
    const run = {
      command: 'pnpm test',
      dir: 'packages/a',
      ok: false,
      exitCode: 1,
      timedOut: false,
      durationMs: 1500,
      tail: ['line one', 'line two', 'AssertionError: expected 1 to be 2'].join('\n') + '\n' + 'x'.repeat(2000),
    }
    const lesson = lessonFromObjectiveFailure(run)
    expect(lesson.length).toBeLessThanOrEqual(LESSON_TEXT_MAX)
    expect(lesson).toContain('AssertionError')
    expect(lesson).toContain('exited with code 1')
    expect(objectiveLine({ command: 'pnpm test' })).toBe('pnpm test')

    const text = buildDebriefText('op-9', false, 1, [run])
    expect(text).toContain('FAIL (cd packages/a && pnpm test) (exit 1)')
    expect(text).toContain('stays active')
    expect(text).not.toContain('✓')
    expect(text).not.toContain('✗')
  })
})
