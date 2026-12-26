import { describe, expect, it } from 'vitest'
import { t } from '../src/client/locales.ts'
import { buildTeamLiveModel, formatCompactTokens, harnessActivityOf, readTeamTasks, subagentContextPercent, subagentModelLabel, subagentModelRoute } from '../src/client/team-live-model.ts'
import type { SquadTeamSnapshot } from '../src/client/team-source.ts'
import { liveSessionOf, memberOf, squadRunOf, stateOf, teamOf } from './agents-fixtures.ts'

describe('live squad model', () => {
  it('operator viewing a running squad sees actual DSH children, shared tasks and live Harness sessions joined without invented progress', () => {
    // Given a running squad with a real child on a claimed task and an external member awaiting permission
    const team = teamOf({
      members: [
        memberOf({ id: 'member-review', name: 'Reviewer' }),
        memberOf({ id: 'member-release', name: 'Release check', harness: 'codex-cli' }),
        memberOf({ id: 'member-writer', name: 'Writer' }),
      ],
    })
    const state = stateOf([team], [squadRunOf({ id: 'run-release', sessionId: 'lead-1', createdAt: 1_000, goal: 'Ship the review notes' })])
    const snapshot: SquadTeamSnapshot = {
      state: 'ready',
      leadSessionId: 'lead-1',
      leadRunning: true,
      rows: [
        { id: 'child-review', label: 'Reviewer', mode: 'continuable', createdAt: 2_000, running: true },
        { id: 'child-builder', label: 'Builder', mode: 'continuable', createdAt: 3_000, running: false },
      ],
    }
    const tasks = { tasks: [
      { id: 'task-review', subject: 'Review the release diff', status: 'in_progress', ownerId: 'child-review', ownerName: 'Reviewer', ready: true },
      { id: 'task-done', subject: 'Confirm the change list', status: 'completed', ownerId: 'lead-1', ownerName: 'lead', ready: true },
      { id: 'task-next', subject: 'Publish the notes', status: 'pending', blockedBy: [], ready: true },
    ] }
    const external = liveSessionOf({
      id: 'harness-live-1', parentSessionId: 'lead-1', runId: undefined, createdAt: 2_500, status: 'waiting-permission',
      permission: { requestId: 'permission-1', title: 'Install the browser runtime?', summary: 'Playwright needs the browser binary.', options: [] },
    })
    // When the panel builds the live view
    const model = buildTeamLiveModel({ sessionId: 'lead-1', now: 1_000 + 18 * 60_000, state, snapshot, harnessSessions: [external], tasksProjection: tasks })
    // Then only running members are active and their actions are the tasks they actually claimed
    expect(model?.title).toBe('Ship the review notes')
    expect(model?.status).toBe('waiting')
    expect(model?.statusLabel).toBe(t('teamLive.status.waiting'))
    expect(model?.elapsedMs).toBe(18 * 60_000)
    expect(model?.members.map(member => member.name)).toEqual(['Lead', 'Reviewer', 'Builder', 'Release check'])
    expect(model?.active.map(member => member.name)).toEqual(['Lead', 'Reviewer'])
    expect(model?.active.find(member => member.name === 'Reviewer')?.action).toBe('Review the release diff')
    expect(model?.active.find(member => member.name === 'Lead')?.action).toBe(t('teamLive.action.lead'))
    // And the external member is pinned as a real request rather than put in the active roster
    expect(model?.needs).toHaveLength(1)
    expect(model?.needs[0]?.name).toBe('Release check')
    expect(model?.needs[0]?.action).toBe('Install the browser runtime?')
    expect(model?.needs[0]?.attentionDetail).toBe('Playwright needs the browser binary.')
    // And completed and pending work stay counts, with a configured member who never appeared kept separate
    expect(model?.completedTasks.map(task => task.subject)).toEqual(['Confirm the change list'])
    expect(model?.pendingTasks.map(task => task.subject)).toEqual(['Publish the notes'])
    expect(model?.unspawned?.map(member => member.name)).toEqual(['Writer'])
    expect(model?.others.map(member => member.name)).toEqual(['Builder'])
    expect(JSON.stringify(model)).not.toContain('%')
  })

  it('operator viewing an idle Lead without shared tasks sees honest fallback wording', () => {
    // Given an idle Lead with no shared task projection, When the live model is built, Then fallback wording is used and configured but unspawned members stay separate.
    const team = teamOf({ members: [memberOf({ id: 'member-review', name: 'Reviewer' })] })
    const state = stateOf([team], [squadRunOf({ sessionId: 'lead-1', createdAt: 1_000, goal: undefined })])
    const snapshot: SquadTeamSnapshot = { state: 'ready', leadSessionId: 'lead-1', leadRunning: false, rows: [] }
    const model = buildTeamLiveModel({ sessionId: 'lead-1', now: 61_000, state, snapshot })
    expect(model?.title).toBeUndefined()
    expect(model?.squadName).toBe('Squad one')
    expect(model?.status).toBe('idle')
    expect(model?.active).toEqual([])
    expect(model?.needs).toEqual([])
    expect(model?.tasks).toEqual([])
    expect(model?.members.find(member => member.role === 'lead')?.action).toBe(t('teamLive.action.lead'))
    expect(model?.unspawned?.map(member => member.name)).toEqual(['Reviewer'])
  })

  it('operator viewing a pending catalog sees activity remain unknown until a real state is reported', () => {
    // Given a pending live catalog and a recorded run, When the model is built before and after the Lead reports running, Then activity stays unknown until the real running state arrives.
    const team = teamOf({ members: [memberOf({ id: 'member-review', name: 'Reviewer' })] })
    const state = stateOf([team], [squadRunOf({ sessionId: 'lead-1', createdAt: 1_000 })])
    const unknown = buildTeamLiveModel({ sessionId: 'lead-1', now: 2_000, state, snapshot: { state: 'pending' } })
    expect(unknown?.status).toBe('unknown')
    expect(unknown?.statusLabel).toBe(t('teamLive.status.unknown'))
    expect(unknown?.active).toEqual([])
    const started = buildTeamLiveModel({ sessionId: 'lead-1', now: 2_000, state, snapshot: { state: 'pending', leadRunning: true } })
    expect(started?.status).toBe('running')
    expect(started?.active.map(member => member.name)).toEqual(['Lead'])
    expect(started?.active[0]?.action).toBe(t('teamLive.action.lead'))
  })

  it('operator reading team tasks sees malformed or deleted entries ignored rather than treated as progress', () => {
    // Given a task projection containing valid, deleted, malformed and null entries, When readTeamTasks runs, Then only the valid task survives.
    expect(readTeamTasks(undefined)).toBeUndefined()
    expect(readTeamTasks({ tasks: 'not-an-array' })).toBeUndefined()
    expect(readTeamTasks({ tasks: [
      { id: 'ok', subject: 'Keep me', status: 'pending' },
      { id: 'deleted', subject: 'Ignore me', status: 'deleted' },
      { id: 'broken', subject: 'Missing status' },
      null,
    ] })).toEqual([{ id: 'ok', subject: 'Keep me', status: 'pending' }])
  })

  it('operator reading Harness activity sees only the latest recorded action', () => {
    // Given a live Harness session with an assistant note followed by a running tool, When its activity is summarized, Then only the latest recorded action is reported.
    const session = liveSessionOf({
      status: 'running',
      transcript: [
        { seq: 1, kind: 'assistant', text: 'Checking the installer', createdAt: 10 },
        { seq: 2, kind: 'tool', text: 'Install runtime', createdAt: 20, tool: { id: 't2', title: 'Install runtime', status: 'in_progress' } },
      ],
    })
    expect(harnessActivityOf(session)).toBe(t('teamLive.action.toolRunning', { title: 'Install runtime' }))
    expect(harnessActivityOf(liveSessionOf({ status: 'idle', transcript: [] }))).toBe(t('teamLive.action.idle'))
  })

  it('operator reading subagent driver facts sees catalog labels, compact tokens and bounded occupancy', () => {
    // Given a catalog entry naming one provider route and a set of token counts
    const models = [{ provider: 'deepseek', model: 'deepseek-v4', label: 'DeepSeek V4' }]
    // When the label, full route, compact count and occupancy are resolved
    expect(subagentModelLabel({ provider: 'deepseek', model: 'deepseek-v4' }, models)).toBe('DeepSeek V4')
    expect(subagentModelLabel({ provider: 'other', model: 'deepseek-v4' }, models)).toBe('deepseek-v4')
    expect(subagentModelLabel({ model: 'deepseek-v4' }, undefined)).toBe('deepseek-v4')
    expect(subagentModelRoute({ provider: 'deepseek', model: 'deepseek-v4' })).toBe('deepseek/deepseek-v4')
    expect(subagentModelRoute({ model: 'deepseek-v4' })).toBe('deepseek-v4')
    expect(formatCompactTokens(999)).toBe('999')
    expect(formatCompactTokens(54_000)).toBe('54K')
    expect(formatCompactTokens(128_000)).toBe('128K')
    expect(formatCompactTokens(1_250_000)).toBe('1.3M')
    // Then occupancy stays bounded and absent without a positive capacity
    expect(subagentContextPercent({ usedTokens: 54_000, contextWindow: 128_000 })).toBe(42)
    expect(subagentContextPercent({ usedTokens: 200_000, contextWindow: 128_000 })).toBe(100)
    expect(subagentContextPercent({ usedTokens: 50_000 })).toBeUndefined()
    expect(subagentContextPercent({ usedTokens: 50, contextWindow: 0 })).toBeUndefined()
  })
})
