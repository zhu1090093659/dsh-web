import { describe, expect, it } from 'vitest'
import { planFormation, type FormationCandidate, type FormationSlot, type FormationStep } from '../src/core/formation.ts'
import {
  applyBriefingGo,
  applyFinish,
  applyPause,
  claimDispatch,
  createMachineSnapshot,
  dispatchableTasks,
  reportTasks,
  type FormationMachineSnapshot,
} from '../src/core/formation-machine.ts'

function setup(formation: string, extra: Record<string, unknown> = {}) {
  const candidates: FormationCandidate[] = [
    { target: 'e1', name: 'E1', runtime: 'harness', adapter: 'claude', harness: 'claude' },
    { target: 'e2', name: 'E2', runtime: 'dsh', preset: 'standard' },
    { target: 'e3', name: 'E3', runtime: 'dsh', model: 'other/model' },
    { target: 'rev', name: 'Rev', runtime: 'harness', adapter: 'codex', harness: 'codex' },
    { target: 'scout', name: 'Scout', runtime: 'dsh' },
  ]
  const result = planFormation({
    formation,
    candidates,
    task: 'Build the module',
    ...extra,
  })
  if (!('value' in result)) throw new Error('reason' in result ? result.reason : 'bad plan')
  return result.value
}

describe('formation briefing gate', () => {
  it('operator cannot claim engineers during briefing until human confirmation opens battle', () => {
    // Given an operation in briefing phase with a scout, When claiming engineer vs scout, Then only scout is allowed until briefing go.
    const plan = setup('cover', { scoutTarget: 'scout' })
    const initial = createMachineSnapshot('briefing')
    const opts = { maxRework: 3, task: 'Build the module' }

    const allowedBriefing = dispatchableTasks(initial, plan.steps, plan.slots, opts)
    expect(allowedBriefing.map(task => task.slotKey)).toEqual(['scout'])

    const refused = claimDispatch(initial, plan.steps, plan.slots, ['engineer-1'], opts)
    expect('error' in refused && refused.error).toBe('formation-gate')
    expect('error' in refused && refused.reason).toContain('human confirmation')

    const scoutClaim = claimDispatch(initial, plan.steps, plan.slots, ['scout'], opts)
    expect('value' in scoutClaim).toBe(true)
    if (!('value' in scoutClaim)) return

    const scoutReport = reportTasks(scoutClaim.value.state, plan.steps, plan.slots, [{ slotKey: 'scout', ok: true, summary: 'mapped packages' }], 3)
    expect('value' in scoutReport).toBe(true)
    if (!('value' in scoutReport)) return

    const battle = applyBriefingGo(scoutReport.value.state)
    expect(battle.phase).toBe('battle')
    const battleClaim = claimDispatch(battle, plan.steps, plan.slots, ['engineer-1'], opts)
    expect('value' in battleClaim).toBe(true)
  })
})

describe('formation step machine', () => {
  it('operator relay refuses starting engineer two before engineer one is done and reviewed', () => {
    // Given a relay plan in battle, When claiming ahead or skipping review, Then formation-gate refuses until the prior step is done.
    const plan = setup('relay', { engineerTargets: ['e1', 'e2'] })
    const opts = { maxRework: 3, task: 'Build the module' }
    let state = applyBriefingGo(createMachineSnapshot('briefing'))

    const ahead = claimDispatch(state, plan.steps, plan.slots, ['engineer-2'], opts)
    expect('error' in ahead && ahead.error).toBe('formation-gate')

    const c1 = claimDispatch(state, plan.steps, plan.slots, ['engineer-1'], opts)
    expect('value' in c1).toBe(true)
    if (!('value' in c1)) return
    state = c1.value.state

    const duplicate = claimDispatch(state, plan.steps, plan.slots, ['engineer-1'], opts)
    expect('error' in duplicate && duplicate.error).toBe('formation-gate')

    const r1 = reportTasks(state, plan.steps, plan.slots, [{ slotKey: 'engineer-1', ok: true }], 3)
    expect('value' in r1).toBe(true)
    if (!('value' in r1)) return
    state = r1.value.state
    expect(state.currentStepIndex).toBe(1)

    const skipReview = claimDispatch(state, plan.steps, plan.slots, ['engineer-2'], opts)
    expect('error' in skipReview && skipReview.error).toBe('formation-gate')

    const cRev = claimDispatch(state, plan.steps, plan.slots, ['reviewer'], opts)
    expect('value' in cRev).toBe(true)
    if (!('value' in cRev)) return
    const rRev = reportTasks(cRev.value.state, plan.steps, plan.slots, [{ slotKey: 'reviewer', ok: true }], 3)
    expect('value' in rRev).toBe(true)
    if (!('value' in rRev)) return
    state = rRev.value.state
    expect(state.currentStepIndex).toBe(2)

    const c2 = claimDispatch(state, plan.steps, plan.slots, ['engineer-2'], opts)
    expect('value' in c2).toBe(true)
  })

  it('operator pincer starts parallel areas together and rework never redoes finished areas', () => {
    // Given two pincer areas in step 0, When both claim and one fails, Then both were startable together and retry allows only the failed area.
    const plan = setup('pincer', { areas: ['packages/a', 'packages/b'] })
    const opts = { maxRework: 2, task: 'Build the module' }
    let state: FormationMachineSnapshot = createMachineSnapshot('battle')

    const both = claimDispatch(state, plan.steps, plan.slots, ['engineer-1', 'engineer-2'], opts)
    expect('value' in both).toBe(true)
    if (!('value' in both)) return
    expect(both.value.claimed.map(task => task.area)).toEqual(['packages/a', 'packages/b'])
    state = both.value.state

    const mixed = reportTasks(state, plan.steps, plan.slots, [
      { slotKey: 'engineer-1', ok: true, summary: 'area A green' },
      { slotKey: 'engineer-2', ok: false, summary: 'area B failed tests' },
    ], opts.maxRework)
    expect('value' in mixed).toBe(true)
    if (!('value' in mixed)) return
    state = mixed.value.state
    expect(mixed.value.allStepsDone).toBe(false)
    expect(state.currentStepIndex).toBe(0)

    const retryable = dispatchableTasks(state, plan.steps, plan.slots, opts)
    expect(retryable.map(task => task.slotKey)).toEqual(['engineer-2'])

    const retryClaim = claimDispatch(state, plan.steps, plan.slots, ['engineer-2'], opts)
    expect('value' in retryClaim).toBe(true)
    if (!('value' in retryClaim)) return
    const finishB = reportTasks(retryClaim.value.state, plan.steps, plan.slots, [{ slotKey: 'engineer-2', ok: true }], opts.maxRework)
    expect('value' in finishB && finishB.value.state.currentStepIndex).toBe(1)
  })

  it('member rework budget stops retry loops after maxRework and flags needsUser', () => {
    // Given maxRework 1, When a slot fails twice, Then the first failure can be retried and the second exhausts the budget for user decision.
    const plan = setup('cover', { engineerTargets: ['e1'] })
    const opts = { maxRework: 1, task: 'Build the module' }
    let state = createMachineSnapshot('battle')

    const c1 = claimDispatch(state, plan.steps, plan.slots, ['engineer-1'], opts)
    if (!('value' in c1)) throw new Error('claim 1 failed')
    const f1 = reportTasks(c1.value.state, plan.steps, plan.slots, [{ slotKey: 'engineer-1', ok: false, summary: 'fail 1' }], opts.maxRework)
    if (!('value' in f1)) throw new Error('report 1 failed')
    expect(f1.value.needsUser).toBe(false)

    const c2 = claimDispatch(f1.value.state, plan.steps, plan.slots, ['engineer-1'], opts)
    if (!('value' in c2)) throw new Error('retry claim failed')
    expect(c2.value.claimed[0]?.reworks).toBe(1)
    const f2 = reportTasks(c2.value.state, plan.steps, plan.slots, [{ slotKey: 'engineer-1', ok: false, summary: 'fail 2' }], opts.maxRework)
    if (!('value' in f2)) throw new Error('report 2 failed')
    expect(f2.value.needsUser).toBe(true)
    expect(f2.value.exhaustedSlots).toEqual(['engineer-1'])

    const third = claimDispatch(f2.value.state, plan.steps, plan.slots, ['engineer-1'], opts)
    expect('error' in third && third.error).toBe('formation-gate')
    expect(dispatchableTasks(f2.value.state, plan.steps, plan.slots, opts)).toEqual([])
  })

  it('user budget pause blocks dispatch while paused and terminal states stay closed', () => {
    // Given an active battle operation, When paused for budget and later ended, Then claims are refused with formation-paused and never resume after end.
    const plan: { steps: readonly FormationStep[]; slots: readonly FormationSlot[] } = setup('cover')
    const opts = { maxRework: 3, task: 'Build' }
    const running = createMachineSnapshot('battle')
    const paused = applyPause(running, true, 'budget')
    expect(dispatchableTasks(paused, plan.steps, plan.slots, opts)).toEqual([])
    const claim = claimDispatch(paused, plan.steps, plan.slots, ['engineer-1'], opts)
    expect('error' in claim && claim.error).toBe('formation-paused')

    const resumed = applyPause(paused, false)
    expect(resumed.paused).toBe(false)
    expect(resumed.pauseReason).toBeUndefined()

    const ended = applyFinish(paused, 'ended')
    expect(ended.phase).toBe('ended')
    expect(applyPause(ended, false).phase).toBe('ended')
    expect(claimDispatch(ended, plan.steps, plan.slots, ['engineer-1'], opts)).toMatchObject({ error: 'formation-gate' })
  })
})
