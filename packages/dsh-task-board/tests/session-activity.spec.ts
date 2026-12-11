import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { TaskRecord } from '../src/core/tasks.ts'
import {
  registerTaskBoardSessionActivity,
  TASK_BOARD_ACTIVITY_ID,
  taskActivitiesForSession,
} from '../src/client/session-activity.tsx'

function makeTask(id: string, executions: TaskRecord['executions']): TaskRecord {
  return {
    id,
    title: `Task ${id}`,
    description: '',
    prompt: '',
    status: 'running',
    createdAt: 1,
    updatedAt: 1,
    executions,
  } as TaskRecord
}

describe('task-board session island activity source', () => {
  it('user sees only unsettled task executions linked to the observed session and preserves snapshot identity', async () => {
    // Given a board controller mirror with tasks across two sessions and a fake sessionActivities service
    const listeners = new Set<() => void>()
    let tasks: readonly TaskRecord[] = [
      makeTask('t-exec', [{ id: 'e1', sessionId: 's-1', startedAt: 1, endedAt: undefined, result: undefined, error: undefined }]),
      makeTask('t-init', [{ id: 'e2', sessionId: 's-child', initiatedBy: 's-1', startedAt: 2, endedAt: undefined, result: undefined, error: undefined }]),
      makeTask('t-done', [{ id: 'e3', sessionId: 's-1', startedAt: 1, endedAt: 3, result: 'succeeded', error: undefined }]),
      makeTask('t-other', [{ id: 'e4', sessionId: 's-2', startedAt: 1, endedAt: undefined, result: undefined, error: undefined }]),
    ]
    const controller = {
      getSnapshot: () => ({ tasks }) as ReturnType<import('../src/core/controller.ts').BoardController['getSnapshot']>,
      subscribe: (fn: () => void) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
    }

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
    class StubSessionActivities extends Service {
      constructor(ctx: Context) { super(ctx, 'sessionActivities') }
      registerSource(source: (typeof registered)[number]) {
        registered.push(source)
        return unregistered
      }
    }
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
      // When registering the activity source and observing session s-1
      const dispose = registerTaskBoardSessionActivity(root, controller)
      await Promise.resolve()
      expect(iconKeys).toEqual([TASK_BOARD_ACTIVITY_ID])
      expect(registered).toHaveLength(1)
      expect(registered[0].id).toBe(TASK_BOARD_ACTIVITY_ID)
      expect(registered[0].title().length).toBeGreaterThan(0)
      expect(panelRegistered).toHaveLength(1)
      expect(panelRegistered[0].observe('s-1').getSnapshot()).toEqual([
        { id: 't-exec', status: 'running', text: 'Task t-exec' },
        { id: 't-init', status: 'running', text: 'Task t-init' },
      ])

      const obs = registered[0].observe('s-1')
      const onNotify = vi.fn()
      const unsub = obs.subscribe(onNotify)
      const first = obs.getSnapshot()

      // Then both executed and initiated open tasks report running, and unrelated/settled tasks are omitted
      expect(first).toEqual([
        { id: 't-exec', status: 'running' },
        { id: 't-init', status: 'running' },
      ])
      expect(obs.getSnapshot()).toBe(first)

      tasks = [...tasks, makeTask('t-other-2', [{ id: 'e5', sessionId: 's-3', startedAt: 4, endedAt: undefined, result: undefined, error: undefined }])]
      for (const fn of listeners) fn()
      expect(onNotify).toHaveBeenCalledTimes(1)
      expect(obs.getSnapshot()).toBe(first)

      tasks = [tasks[0]]
      expect(obs.getSnapshot()).toEqual([{ id: 't-exec', status: 'running' }])
      expect(taskActivitiesForSession(tasks, 's-none')).toEqual([])

      const panelObs = panelRegistered[0].observe('s-1')
      tasks = [{ ...tasks[0], title: 'Renamed task' }]
      expect(panelObs.getSnapshot()).toEqual([{ id: 't-exec', status: 'running', text: 'Renamed task' }])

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
