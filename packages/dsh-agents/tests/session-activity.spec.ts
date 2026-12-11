import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { RunRecord } from '../src/protocol.ts'
import type { AgentsTransport } from '../src/client/host-api.ts'
import {
  AGENTS_ACTIVITY_ID,
  createSquadRunMirror,
  observeAgentsTransport,
  registerAgentsSessionActivity,
} from '../src/client/session-activity.tsx'

function makeRun(overrides: Partial<RunRecord> & Pick<RunRecord, 'id' | 'teamId' | 'sessionId' | 'status'>): RunRecord {
  return {
    createdAt: 1,
    ...overrides,
  }
}

describe('dsh-agents session island activity source', () => {
  it('user observing a squad lead session sees matching squad runs updated by transport calls and live session flags', async () => {
    // Given a run mirror wrapped around transport and a live sessions catalog
    const mirror = createSquadRunMirror()
    const sessionListeners = new Set<() => void>()
    let byId: Record<string, { running?: boolean }> = {
      's-lead': { running: true },
      's-member': { running: true },
    }
    const baseTransport = {
      state: vi.fn(async () => ({
        teams: [],
        runs: [
          makeRun({ id: 'r-lead', teamId: 'team-a', sessionId: 's-lead', status: 'running', kind: 'squad' }),
          makeRun({ id: 'r-member', teamId: 'team-a', memberId: 'm-1', sessionId: 's-member', status: 'running', kind: 'member' }),
          makeRun({ id: 'r-other', teamId: 'team-b', sessionId: 's-other', status: 'running', kind: 'member' }),
        ],
        presets: [],
        workspaces: [],
      })),
      run: vi.fn(async () => makeRun({ id: 'r-new', teamId: 'team-a', memberId: 'm-2', sessionId: 's-new', status: 'running', kind: 'member' })),
      runSquad: vi.fn(),
      createTeam: vi.fn(),
      deleteTeam: vi.fn(),
      saveMember: vi.fn(),
      deleteMember: vi.fn(),
      describe: vi.fn(),
    } as unknown as AgentsTransport
    const wrapped = observeAgentsTransport(baseTransport, mirror)

    const registered: Array<{ id: string; title: () => string; observe: (id: unknown) => { getSnapshot(): unknown; subscribe(fn: () => void): () => void } }> = []
    const unregistered = vi.fn()
    const panelRegistered: Array<{
      id: string
      title: () => string
      observe: (id: unknown) => { getSnapshot(): ReadonlyArray<{ id: string; status: string; text: string }> }
    }> = []
    const unregisteredPanel = vi.fn()
    const iconKeys: string[] = []
    const root = new Context()
    class StubSessions extends Service {
      constructor(ctx: Context) { super(ctx, 'sessions') }
      list = {
        getSnapshot: () => ({ byId }),
        subscribe: (fn: () => void) => {
          sessionListeners.add(fn)
          return () => { sessionListeners.delete(fn) }
        },
      }
    }
    class StubSessionActivities extends Service {
      constructor(ctx: Context) { super(ctx, 'sessionActivities') }
      registerSource(source: (typeof registered)[number]) {
        registered.push(source)
        return unregistered
      }
    }
    await root.plugin(StubSessions)
    await root.plugin(StubSessionActivities)
    class StubSessionPanelActivities extends Service {
      constructor(ctx: Context) { super(ctx, 'sessionPanelActivities') }
      register(source: (typeof panelRegistered)[number]) {
        panelRegistered.push(source)
        return unregisteredPanel
      }
    }
    await root.plugin(StubSessionPanelActivities)
    ;(root as unknown as { slots: unknown }).slots = {
      inject: (_name: string, register: () => () => void) => register(),
      register: (opts: { key: string }, component: () => unknown) => {
        iconKeys.push(opts.key)
        expect((component() as { type?: unknown } | null)?.type).toBe('svg')
        return () => {}
      },
    }

    try {
      // When registering the activity source and priming via transport.state
      const dispose = registerAgentsSessionActivity(root, mirror)
      await Promise.resolve()
      expect(iconKeys).toEqual([AGENTS_ACTIVITY_ID])
      expect(registered).toHaveLength(1)
      expect(registered[0].id).toBe(AGENTS_ACTIVITY_ID)
      expect(panelRegistered).toHaveLength(1)
      expect(panelRegistered[0].id).toBe(AGENTS_ACTIVITY_ID)

      await wrapped.state()
      const leadObs = registered[0].observe('s-lead')
      const unrelatedObs = registered[0].observe('s-unrelated')
      const onChange = vi.fn()
      const unsub = leadObs.subscribe(onChange)

      // Then the lead session sees team-a runs only, while unrelated sessions stay empty
      const initial = leadObs.getSnapshot()
      expect(initial).toEqual([
        { id: 'r-lead', status: 'running' },
        { id: 'r-member', status: 'running' },
      ])
      expect(leadObs.getSnapshot()).toBe(initial)
      expect(unrelatedObs.getSnapshot()).toEqual([])

      // When sessions.list marks s-member as no longer running
      byId = { 's-lead': { running: true }, 's-member': { running: false } }
      for (const fn of sessionListeners) fn()
      expect(onChange).toHaveBeenCalled()
      expect(leadObs.getSnapshot()).toEqual([
        { id: 'r-lead', status: 'running' },
        { id: 'r-member', status: 'done' },
      ])

      // When a new member run is launched through the wrapped transport
      await wrapped.run('team-a', 'm-2')
      expect(leadObs.getSnapshot()).toEqual([
        { id: 'r-new', status: 'running' },
        { id: 'r-lead', status: 'running' },
        { id: 'r-member', status: 'done' },
      ])
      expect(panelRegistered[0].observe('s-lead').getSnapshot()).toEqual([
        { id: 'r-new', status: 'running', text: 'r-new' },
        { id: 'r-lead', status: 'running', text: 'r-lead' },
        { id: 'r-member', status: 'done', text: 'r-member' },
      ])

      unsub()
      dispose()
      await Promise.resolve()
      expect(unregistered).toHaveBeenCalledTimes(1)
      expect(unregisteredPanel).toHaveBeenCalledTimes(1)
    } finally {
      await root.fiber.dispose()
    }
  })
})
