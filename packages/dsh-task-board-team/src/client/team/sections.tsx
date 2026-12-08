import type { CSSProperties, ReactElement } from 'react'
import type { TaskBoardCardDecorationProps, TaskBoardDetailSectionProps } from '../../core/contract.ts'
import { readTaskIssueLink, type TeamIssueLink } from '../../core/identity.ts'
import type { TeamCardView } from '../../host/service.ts'
import { t, type TeamKey } from '../locales.ts'
import { useTeamSummary } from './summary.ts'
import styles from './team.module.css'

const STATUS_KEYS: Record<string, TeamKey> = {
  todo: 'status.todo',
  assigned: 'status.assigned',
  waiting_host: 'status.waiting_host',
  running: 'status.running',
  in_review: 'status.in_review',
  done: 'status.done',
  canceled: 'status.canceled',
  failed: 'status.failed',
}

export function statusLabel(status: string | undefined): string {
  if (status === undefined) return t('detail.empty')
  const key = STATUS_KEYS[status]
  return key === undefined ? status : t(key)
}

export function TeamCardDecoration({ task }: TaskBoardCardDecorationProps): ReactElement | null {
  useTeamSummary()
  const link = readTaskIssueLink(task as never)
  if (link === undefined) return null
  const status = link.hubStatus
  if (status === undefined) {
    return <span className={styles.badge} data-dsh-plugin="task-board-team" data-dsh-part="team-badge">{t('detail.title')}</span>
  }
  return (
    <span className={styles.badge} data-dsh-plugin="task-board-team" data-dsh-part="team-badge" data-hub-status={status}>
      {statusLabel(status)}
    </span>
  )
}

function Field({ label, value }: { label: string; value: string }): ReactElement {
  return (
    <div className={styles.row}>
      <span className={styles.label}>{label}</span>
      <span className={styles.value}>{value}</span>
    </div>
  )
}

function Streams({ view }: { view: TeamCardView | undefined }): ReactElement {
  const comments = view?.comments ?? []
  const activity = view?.activity ?? []
  return (
    <>
      <div>
        <p className={styles.title}>{t('detail.comments')}</p>
        {comments.length === 0
          ? <p className={styles.empty}>{t('detail.empty')}</p>
          : (
              <ul className={styles.list} data-dsh-part="team-comments">
                {comments.map(comment => (
                  <li key={comment.id} className={styles.entry}>
                    <span className={styles.meta}>{comment.author}</span>
                    <span className={styles.body}>{comment.content}</span>
                  </li>
                ))}
              </ul>
            )}
      </div>
      <div>
        <p className={styles.title}>{t('detail.activity')}</p>
        {activity.length === 0
          ? <p className={styles.empty}>{t('detail.empty')}</p>
          : (
              <ul className={styles.list} data-dsh-part="team-activity">
                {activity.map(entry => (
                  <li key={entry.id} className={styles.entry}>
                    <span className={styles.meta}>{entry.type}</span>
                    <span className={styles.body}>{entry.text}</span>
                  </li>
                ))}
              </ul>
            )}
      </div>
    </>
  )
}

export function TeamDetailSection({ task }: TaskBoardDetailSectionProps): ReactElement | null {
  const summary = useTeamSummary()
  const link = readTaskIssueLink(task as never)
  if (link === undefined) return null
  const view = summary?.cards[task.id]
  const pending = (summary?.pendingQuestions ?? []).filter(question => question.taskId === task.id)
  const agent = summary?.agents.find(candidate => candidate.memberId === link.agentMemberId)
  const style: CSSProperties = {}
  return (
    <div className={styles.section} data-dsh-plugin="task-board-team" data-dsh-part="team-detail" style={style}>
      <p className={styles.title}>{t('detail.title')}</p>
      <Field label={t('detail.issue')} value={issueLabel(link)} />
      <Field label={t('detail.status')} value={statusLabel(view?.hubStatus ?? link.hubStatus)} />
      <Field label={t('detail.agent')} value={agent?.name ?? link.agentId ?? t('detail.empty')} />
      <Field label={t('detail.assignee')} value={link.assignee ?? t('detail.empty')} />
      <Field label={t('detail.reviewer')} value={link.reviewer ?? t('detail.empty')} />
      {pending.length === 0 ? null : (
        <div>
          <p className={styles.title}>{t('detail.pending')}</p>
          <ul className={styles.list} data-dsh-part="team-questions">
            {pending.map(question => (
              <li key={question.id} className={styles.entry}>
                <span className={styles.body}>{question.question}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <Streams view={view} />
      {view?.lastError === undefined ? null : <p className={styles.error}>{t('detail.error')}: {view.lastError}</p>}
    </div>
  )
}

export function issueLabel(link: TeamIssueLink): string {
  return link.issueNumber === undefined ? link.issueId : 'issue #' + String(link.issueNumber)
}