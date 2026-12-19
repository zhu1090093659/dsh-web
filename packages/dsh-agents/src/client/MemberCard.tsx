import { useState } from 'react'
import type { ReactNode } from 'react'
import { t } from './locales.ts'
import { permissionLabel } from './permissions.ts'
import { runStatusLabel, runStatusTone } from './runs.ts'
import { StatusGlyph } from './icons.tsx'
import type { HarnessProfile, MemberDefinition, RunRecord } from '../protocol.ts'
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
  harnesses?: readonly HarnessProfile[]
  onRun: () => void
  onOpenSession: ((sessionId: string) => void) | undefined
  onEdit: () => void
  onDelete: () => void
}

/** Clipping is visual only; title and aria-label retain the full value. */
function MetaValue({ value }: { value: string }): ReactNode {
  return <dd className={css.metaValue} title={value} aria-label={value}>{value}</dd>
}

export function MemberCard({ member, run, busy, notice, harnesses, onRun, onOpenSession, onEdit, onDelete }: MemberCardProps): ReactNode {
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const brief = member.brief ?? ''
  const harnessName = member.harness === undefined
    ? undefined
    : harnesses?.find(profile => profile.id === member.harness)?.name ?? member.harness
  const sessionId = run?.sessionId
  const runHarnessId = run?.harness ?? (run !== undefined && sessionId === undefined ? member.harness : undefined)
  const runHarnessLabel = runHarnessId === undefined
    ? undefined
    : harnesses?.find(profile => profile.id === runHarnessId)?.name ?? runHarnessId
  return (
    <article className={css.memberCard} data-dsh-part="member-card">
      <h4 className={css.memberName}>{member.name}</h4>
      {member.harness === undefined ? (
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
      ) : (
        <dl className={css.harnessMeta} data-dsh-part="member-harness">
          <div className={css.metaItem}>
            <dt className={css.metaLabel}>{t('member.harness')}</dt>
            <MetaValue value={harnessName ?? member.harness ?? ''} />
          </div>
        </dl>
      )}
      <p className={css.memberBrief} data-dsh-part="member-brief">{brief}</p>
      <p className={css.runStatus} role="status" data-dsh-part="member-run-status">
        {run === undefined ? null : (
          <>
            <StatusGlyph tone={runStatusTone(run)} />
            <span>{runStatusLabel(run)}</span>
          </>
        )}
      </p>
      {run !== undefined && sessionId === undefined ? (
        <p className={css.harnessNotice} role="status" data-dsh-part="member-harness-run">
          {t('member.harnessRunNotice', { harness: runHarnessLabel ?? member.harness ?? '' })}
        </p>
      ) : null}
      {/* Keep run feedback above the bottom-pinned actions so showing it cannot move the row. */}
      {notice === undefined ? null : (
        <p className={notice.kind === 'failed' ? css.noticeError : css.noticeOk} role={notice.kind === 'failed' ? 'alert' : 'status'}>{notice.message}</p>
      )}
      <div className={css.memberActions}>
        <button type="button" className={css.primary} disabled={busy} onClick={onRun}>
          {busy ? t('member.running') : run === undefined ? t('member.run') : t('member.runAgain')}
        </button>
        {run !== undefined && sessionId !== undefined ? (
          <button
            type="button"
            className={css.secondary}
            disabled={onOpenSession === undefined}
            {...(onOpenSession === undefined ? { title: t('member.openSessionUnavailable') } : {})}
            onClick={onOpenSession === undefined ? undefined : () => { onOpenSession(sessionId) }}
          >
            {t('member.openSession')}
          </button>
        ) : null}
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
