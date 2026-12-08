import type { ReactNode } from 'react'
import { StatusGlyph } from './icons.tsx'
import { t } from './locales.ts'
import type { StatusTone } from './runs.ts'
import css from './agents.module.css'

export type SessionRowVariant = 'lead' | 'teammate' | 'squad-run' | 'member-run'

export interface SessionRowFact {
  label: string
  value: string
}

export interface SessionRowProps {
  variant: SessionRowVariant
  title: string
  badge: string
  status: { label: string; tone: StatusTone }
  facts?: readonly SessionRowFact[]
  detail?: string
  time?: { iso: string; label: string }
  onOpenSession?: () => void
  /** False for an external child: there is no local session, so no disabled opener is shown. */
  openable?: boolean
  openLabel?: string
}

const TONE_CLASS: Record<StatusTone, string> = {
  pending: css.tonePending,
  active: css.toneActive,
  success: css.toneSuccess,
  error: css.toneError,
}

const PARTS: Record<SessionRowVariant, string> = {
  'lead': 'squad-team-row',
  'teammate': 'squad-team-row',
  'squad-run': 'squad-run-row',
  'member-run': 'squad-run-row',
}

export function SessionRow({ variant, title, badge, status, facts, detail, time, onOpenSession, openable, openLabel }: SessionRowProps): ReactNode {
  return (
    <article className={css.row} data-dsh-part={PARTS[variant]} data-dsh-variant={variant}>
      <div className={css.rowHead}>
        <h5 className={css.rowTitle}>{title}</h5>
        <span className={css.rowBadge}>{badge}</span>
      </div>
      <p className={css.rowStatus + ' ' + TONE_CLASS[status.tone]} role="status" data-dsh-part="run-status">
        <StatusGlyph tone={status.tone} />
        <span>{status.label}</span>
      </p>
      {facts === undefined || facts.length === 0 ? null : (
        <dl className={css.meta}>
          {facts.map(fact => (
            <div key={fact.label} className={css.metaItem}>
              <dt className={css.metaLabel}>{fact.label}</dt>
              <dd className={css.metaValue}>{fact.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {detail === undefined || detail === '' ? null : <p className={css.rowDetail} data-dsh-part="squad-row-detail">{detail}</p>}
      {time === undefined ? null : <time className={css.rowTime} dateTime={time.iso}>{time.label}</time>}
      {openable === false ? null : (
        <div className={css.rowActions}>
          <button
            type="button"
            className={css.secondary}
            disabled={onOpenSession === undefined}
            {...(onOpenSession === undefined ? { title: t('member.openSessionUnavailable') } : {})}
            onClick={onOpenSession}
          >
            {openLabel ?? t('member.openSession')}
          </button>
        </div>
      )}
    </article>
  )
}
