import { useEffect, useState, useSyncExternalStore, type ReactElement, type ReactNode } from 'react'
import type { BoardController } from '../core/controller.ts'
import type { TaskRecord } from '../core/tasks.ts'
import { t } from './locales.ts'
import { STATUS_KEY } from './board/status-key.ts'
import { HOME_COUNT_STATUSES, selectHomeSummary, type HomeScope } from './home-summary-model.ts'
import css from './home-summary.module.css'

export interface HomeWorkspaceSource {
  getSnapshot: () => string | undefined
  subscribe: (listener: () => void) => () => void
}

export interface HomeTaskSummaryProps {
  controller: BoardController
  onOpenBoard: () => void
  onOpenTask: (taskId: string) => void
  onNewTask: (workspaceId?: string) => void
  currentWorkspaceId?: string | undefined
}

export interface HomeFlagSource {
  getSnapshot: () => boolean
  subscribe: (listener: () => void) => () => void
}

export interface HomeHeroFrameProps {
  hero?: boolean
  children?: ReactNode
  controller: BoardController
  onOpenBoard: () => void
  onOpenTask: (taskId: string) => void
  onNewTask: (workspaceId?: string) => void
  currentWorkspace: HomeWorkspaceSource
  homeSummaryEnabledSource: HomeFlagSource
}

export function HomeHeroFrame(props: HomeHeroFrameProps): ReactElement {
  const currentWorkspaceId = useSyncExternalStore(
    props.currentWorkspace.subscribe,
    props.currentWorkspace.getSnapshot,
  )
  const summaryEnabled = useSyncExternalStore(
    props.homeSummaryEnabledSource.subscribe,
    props.homeSummaryEnabledSource.getSnapshot,
  )
  if (props.hero !== true || !summaryEnabled) return <>{props.children}</>
  return (
    <div className={css.heroFrame} data-dsh-taskboard-hero-frame="">
      {props.children}
      <HomeTaskSummary
        controller={props.controller}
        onOpenBoard={props.onOpenBoard}
        onOpenTask={props.onOpenTask}
        onNewTask={props.onNewTask}
        currentWorkspaceId={currentWorkspaceId}
      />
    </div>
  )
}

function renderStatusLabel(task: TaskRecord): string {
  return t(STATUS_KEY[task.status])
}

export function HomeTaskSummary({
  controller,
  onOpenBoard,
  onOpenTask,
  onNewTask,
  currentWorkspaceId,
}: HomeTaskSummaryProps): ReactElement {
  const [snapshot, setSnapshot] = useState(() => controller.getSnapshot())
  useEffect(() => controller.subscribe(() => setSnapshot(controller.getSnapshot())), [controller])
  const [preferredScope, setPreferredScope] = useState<HomeScope>('all')
  const workspaceIds = snapshot.executionOptions.workspaces.map(item => item.workspaceId)
  const view = selectHomeSummary({
    tasks: snapshot.tasks,
    visibility: snapshot.visibility,
    scope: preferredScope,
    currentWorkspaceId,
    boardWorkspaceIds: workspaceIds,
  })
  const canUseCurrent = view.canUseCurrent
  useEffect(() => {
    if (preferredScope === 'current' && !canUseCurrent) setPreferredScope('all')
  }, [preferredScope, canUseCurrent])
  const projectTitles = new Map(
    snapshot.executionOptions.workspaces.map(item => [item.workspaceId, item.title]),
  )
  const scopeLabel = t('board.project')
  const currentHint = t('board.home.scopeCurrentUnavailable')
  const onCreateInScope = (): void => {
    onNewTask(view.scope === 'current' ? currentWorkspaceId : undefined)
  }

  return (
    <div className={css.card} data-dsh-plugin="task-board" data-dsh-part="home-summary">
      <div className={css.header}>
        <h3 className={css.title}>{t('board.title')}</h3>
        <div className={css.headerControls}>
          <div className={css.scopeGroup} role="group" aria-label={scopeLabel} data-dsh-part="home-scope">
            <button
              type="button"
              className={css.scopeButton}
              data-active={view.scope === 'all' ? 'true' : undefined}
              aria-pressed={view.scope === 'all'}
              onClick={() => { setPreferredScope('all') }}
            >
              {t('board.projectAll')}
            </button>
            <button
              type="button"
              className={css.scopeButton}
              data-active={view.scope === 'current' ? 'true' : undefined}
              aria-pressed={view.scope === 'current'}
              disabled={!canUseCurrent}
              title={canUseCurrent ? undefined : currentHint}
              aria-label={canUseCurrent
                ? t('board.home.scopeCurrent')
                : `${t('board.home.scopeCurrent')}: ${currentHint}`}
              onClick={() => { setPreferredScope('current') }}
            >
              {t('board.home.scopeCurrent')}
            </button>
          </div>
          <button
            type="button"
            className={css.openButton}
            data-dsh-part="home-open-board"
            onClick={onOpenBoard}
          >
            {t('board.home.openBoard')}
          </button>
        </div>
      </div>

      <div className={css.counts} data-dsh-part="home-counts">
        {HOME_COUNT_STATUSES.map(status => (
          <span key={status} className={css.countItem} data-status={status}>
            <span className={css.countDot} data-status={status} aria-hidden="true" />
            <span className={css.countText}>{`${t(STATUS_KEY[status])} ${String(view.counts[status])}`}</span>
          </span>
        ))}
      </div>

      {snapshot.transportError !== undefined ? (
        <div className={css.stateBox} data-dsh-part="home-error">
          <p className={css.stateText} title={snapshot.transportError}>{t('board.home.error')}</p>
          <button
            type="button"
            className={css.stateButton}
            data-dsh-part="home-retry"
            onClick={() => { void controller.retryHostSync() }}
          >
            {t('board.home.retry')}
          </button>
        </div>
      ) : snapshot.host === undefined ? (
        <div className={css.stateBox}><p className={css.stateText} data-dsh-part="home-loading">{t('board.home.loading')}</p></div>
      ) : view.items.length === 0 ? (
        <div className={css.stateBox} data-dsh-part="home-empty">
          <p className={css.stateText}>{t('board.home.empty')}</p>
          <button
            type="button"
            className={css.stateButton}
            data-dsh-part="home-new-task"
            onClick={onCreateInScope}
          >
            {t('board.new')}
          </button>
        </div>
      ) : (
        <>
          <ul className={css.list}>
            {view.items.map(task => {
              const projectTitle = view.scope === 'all' && task.workspaceId !== undefined
                ? projectTitles.get(task.workspaceId)
                : undefined
              return (
                <li key={task.id} className={css.listItem}>
                  <button
                    type="button"
                    className={css.taskRow}
                    data-dsh-part="home-task"
                    data-task-id={task.id}
                    onClick={() => { onOpenTask(task.id) }}
                  >
                    <span className={css.statusDot} data-status={task.status} aria-hidden="true" />
                    <span className={css.taskTitle}>{task.title}</span>
                    <span className={css.taskMeta}>
                      {task.needsYou === true
                        ? <span className={css.needsYouTag}>{t('board.home.needsYou')}</span>
                        : <span className={css.taskStatusText}>{renderStatusLabel(task)}</span>}
                      {projectTitle !== undefined && projectTitle !== '' && (
                        <span className={css.taskProject}>{projectTitle}</span>
                      )}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
          {view.remainingCount > 0 && (
            <button
              type="button"
              className={css.viewAllButton}
              data-dsh-part="home-view-all"
              onClick={onOpenBoard}
            >
              {t('board.home.viewAll', { count: String(view.totalActive) })}
            </button>
          )}
        </>
      )}
    </div>
  )
}
