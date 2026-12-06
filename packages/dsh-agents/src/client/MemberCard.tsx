import { useState } from 'react'
import type { ReactNode } from 'react'
import { t } from './locales.ts'
import { permissionLabel } from './permissions.ts'
import { runStatusLabel, runStatusTone } from './runs.ts'
import { StatusGlyph } from './icons.tsx'
import type { MemberDefinition, RunRecord } from '../protocol.ts'
import css from './agents.module.css'

export interface MemberNotice {
  memberId: string
  kind: 'ok' | 'failed'
  message: string
}

export interface MemberCardProps {
  member: MemberDefinition
  run: RunRecord | undefined
  busy: boolean
  notice: MemberNotice | undefined
  onRun: () => void
  onOpenSession: ((sessionId: string) => void) | undefined
  onEdit: () => void
  onDelete: () => void
}

/** Clipping is visual only; title and aria-label retain the full value. */
function MetaValue({ value }: { value: string }): ReactNode {
  return <dd className={css.metaValue} title={value} aria-label={value}>{value}</dd>
}

export function MemberCard({ member, run, busy, notice, onRun, onOpenSession, onEdit, onDelete }: MemberCardProps): ReactNode {
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const brief = member.brief ?? ''
  return (
    <article className={css.memberCard} data-dsh-part="member-card">
      <h4 className={css.memberName}>{member.name}</h4>
      <dl className={css.meta}>
        <div className={css.metaItem}>
          <dt className={css.metaLabel}>{t('member.preset')}</dt>
          <MetaValue value={member.preset === undefined || member.preset === '' ? t('member.inherit') : member.preset} />
        </div>
        <div className={css.metaItem}>
          <dt className={css.metaLabel}>{t('member.permission')}</dt>
          <MetaValue value={permissionLabel(member.permission)} />
        </div>
        <div className={css.metaItem}>
          <dt className={css.metaLabel}>{t('member.model')}</dt>
          <MetaValue value={member.model === undefined || member.model === '' ? t('member.inherit') : member.model} />
        </div>
      </dl>
      <p className={css.memberBrief} data-dsh-part="member-brief">{brief}</p>
      <p className={css.runStatus} role="status" data-dsh-part="member-run-status">
        {run === undefined ? null : (
          <>
            <StatusGlyph tone={runStatusTone(run)} />
            <span>{runStatusLabel(run)}</span>
          </>
        )}
      </p>
      {/* Keep run feedback above the bottom-pinned actions so showing it cannot move the row. */}
      {notice === undefined ? null : (
        <p className={notice.kind === 'failed' ? css.noticeError : css.noticeOk} role={notice.kind === 'failed' ? 'alert' : 'status'}>{notice.message}</p>
      )}
      <div className={css.memberActions}>
        <button type="button" className={css.primary} disabled={busy} onClick={onRun}>
          {busy ? t('member.running') : run === undefined ? t('member.run') : t('member.runAgain')}
        </button>
        {run === undefined ? null : (
          <button
            type="button"
            className={css.secondary}
            disabled={onOpenSession === undefined}
            {...(onOpenSession === undefined ? { title: t('member.openSessionUnavailable') } : {})}
            onClick={onOpenSession === undefined ? undefined : () => { onOpenSession(run.sessionId) }}
          >
            {t('member.openSession')}
          </button>
        )}
        <button type="button" className={css.secondary} disabled={busy} onClick={onEdit}>{t('member.edit')}</button>
        {confirmingDelete ? (
          <>
            <button type="button" className={css.danger} disabled={busy} onClick={() => { setConfirmingDelete(false); onDelete() }}>
              {t('member.deleteConfirm')}
            </button>
            <button type="button" className={css.secondary} onClick={() => { setConfirmingDelete(false) }}>{t('member.cancel')}</button>
          </>
        ) : (
          <button type="button" className={css.secondary} disabled={busy} onClick={() => { setConfirmingDelete(true) }}>{t('member.delete')}</button>
        )}
      </div>
    </article>
  )
}
