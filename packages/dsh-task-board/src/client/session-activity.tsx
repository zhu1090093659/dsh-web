/**
 * Session island activity source for `dsh-task-board`.
 *
 * Reports ongoing task-board executions tied to a Session (either the Session
 * executing a card or the Session that initiated that card's execution) to the
 * official `sessionActivities` service and contributes a matching 16px glyph
 * to `conversation.session.panel.activity.icon`. Reads exclusively from the
 * live {@link BoardController} mirror so observing a Session costs zero extra
 * network traffic.
 */
import { createElement, type ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { BoardController } from '../core/controller.ts'
import type { TaskRecord } from '../core/tasks.ts'
import { t } from './locales.ts'

/** Stable source id shared with the keyed `conversation.session.panel.activity.icon` entry. */
export const TASK_BOARD_ACTIVITY_ID = 'dsh-task-board'

/** Official `SessionActivityStatus` subset reported to `sessionActivities`. */
export type TaskBoardActivityStatus = 'queued' | 'running' | 'stopping' | 'done' | 'failed' | 'inactive'

/** One reported activity unit matching `@deepseek-ai/dsh-client-ui-session-panel`. */
export interface TaskBoardSessionActivity {
  readonly id: string
  readonly status: TaskBoardActivityStatus
}

interface ObservableActivities {
  getSnapshot(): readonly TaskBoardSessionActivity[]
  subscribe(listener: () => void): () => void
}

interface SessionActivitiesFace {
  registerSource(source: {
    readonly id: string
    readonly title: () => string
    readonly observe: (sessionId: unknown) => ObservableActivities
  }): () => void
}

interface ActivitySlotsFace {
  inject(name: string, register: () => () => void): () => void
  register(options: { name: string; key: string }, component: () => ReactNode): () => void
}

const EMPTY_ACTIVITIES: readonly TaskBoardSessionActivity[] = []

function sameActivities(
  left: readonly TaskBoardSessionActivity[],
  right: readonly TaskBoardSessionActivity[],
): boolean {
  return left.length === right.length
    && left.every((item, index) => item.id === right[index]?.id && item.status === right[index]?.status)
}

/**
 * Derive the ongoing task activities linked to one Session id.
 * A card counts when it has an unsettled execution (`endedAt === undefined`)
 * whose own `sessionId` or `initiatedBy` matches `sessionId`.
 */
export function taskActivitiesForSession(
  tasks: readonly TaskRecord[],
  sessionId: string,
): readonly TaskBoardSessionActivity[] {
  const active: TaskBoardSessionActivity[] = []
  for (const task of tasks) {
    const matches = task.executions.some(
      exec => exec.endedAt === undefined && (exec.sessionId === sessionId || exec.initiatedBy === sessionId),
    )
    if (matches) active.push({ id: task.id, status: 'running' })
  }
  return active.length === 0 ? EMPTY_ACTIVITIES : active
}

/** 16px task-board glyph rendered in the Session island header toggle. */
export function TaskBoardActivityIcon(): ReactNode {
  return createElement(
    'svg',
    {
      viewBox: '0 0 16 16',
      width: 16,
      height: 16,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: '1.3',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    createElement('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 1.5 }),
    createElement('path', { d: 'M2 6.5h12M6.5 6.5v7' }),
  )
}

/**
 * Register the optional `sessionActivities` source and matching island icon.
 * Returns a disposer releasing both when the board UI unmounts or disables.
 */
export function registerTaskBoardSessionActivity(
  ctx: ClientContext,
  controller: Pick<BoardController, 'getSnapshot' | 'subscribe'>,
): () => void {
  const disposers: Array<() => void> = []

  const injectFn = (ctx as unknown as { inject?: (deps: readonly string[], cb: (scope: ClientContext) => void) => { dispose(): unknown } }).inject
  if (typeof injectFn === 'function') {
    let stopSource: (() => void) | undefined
    const releaseSource = (): void => {
      const stop = stopSource
      stopSource = undefined
      stop?.()
    }
    const fork = injectFn.call(ctx, ['sessionActivities'], (scope) => {
      const service = (scope as unknown as { get?(name: string): unknown }).get?.('sessionActivities') as SessionActivitiesFace | undefined
      if (typeof service?.registerSource !== 'function') return
      scope.effect(() => {
        releaseSource()
        stopSource = service.registerSource({
          id: TASK_BOARD_ACTIVITY_ID,
          title: () => t('activity.title'),
          observe: (sessionId) => {
            const key = String(sessionId)
            let cachedTasks: readonly TaskRecord[] | undefined
            let cached: readonly TaskBoardSessionActivity[] = EMPTY_ACTIVITIES
            return {
              getSnapshot: () => {
                const tasks = controller.getSnapshot().tasks
                if (tasks !== cachedTasks) {
                  cachedTasks = tasks
                  const next = taskActivitiesForSession(tasks, key)
                  if (!sameActivities(cached, next)) cached = next
                }
                return cached
              },
              subscribe: listener => controller.subscribe(listener),
            }
          },
        })
        return releaseSource
      }, 'task-board: session activity source')
    })
    disposers.push(() => {
      releaseSource()
      void fork?.dispose?.()
    })
  }

  const slots = (ctx as unknown as { slots?: ActivitySlotsFace }).slots
  if (typeof slots?.inject === 'function' && typeof slots?.register === 'function') {
    disposers.push(slots.inject(
      'conversation.session.panel.activity.icon',
      () => slots.register({
        name: 'conversation.session.panel.activity.icon',
        key: TASK_BOARD_ACTIVITY_ID,
      }, TaskBoardActivityIcon),
    ))
  }

  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
