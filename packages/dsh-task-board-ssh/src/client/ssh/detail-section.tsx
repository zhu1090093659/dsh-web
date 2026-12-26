/**
 * The section reads card payloads and the published summary, and shows run state or logs only for targeted cards.
 */
import { useEffect, useRef, useState } from 'react'
import { SSH_EXTENSION_ID } from '../../core/action.ts'
import type { TaskBoardExtensionActionRequest } from '../../core/contract.ts'
import type { SshAgentKind, SshTarget } from '../../core/target.ts'
import { t, type TaskBoardSshKey } from '../locales.ts'
import { HelpHint } from '../HelpHint.tsx'
import type { SshDetailSectionProps } from '../seat-props.ts'
import { SshLogBuffer } from './log-buffer.ts'
import { SshLogView } from './log-view.tsx'
import { draftOf, isSshRunActive, sshCardView, targetSummaryParts } from './model.ts'
import { getLastBoardError, useHostHalfStatus, usePublishedSummary } from './summary.ts'
import { SshTargetForm } from './target-form.tsx'
import css from '../ssh.module.css'

const PLUGIN_ATTR = 'task-board-ssh'

const AUTO_PAGE_MAX_BYTES = 512 * 1024

function phaseKey(phase: ReturnType<typeof sshCardView>['phase']): TaskBoardSshKey {
  return `run.${phase}`
}

function agentLabel(kind: SshAgentKind): string {
  return t(`detail.agent.${kind}`)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function SshDetailSection({ task, dispatch }: SshDetailSectionProps) {
  const view = sshCardView(task)
  const summary = usePublishedSummary()
  const hostHalf = useHostHalfStatus()
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [sending, setSending] = useState(false)
  const [queuedLocal, setQueuedLocal] = useState(false)
  const [text, setText] = useState('')
  const [error, setError] = useState<string | undefined>()
  const buffer = useRef<SshLogBuffer | undefined>(undefined)
  if (buffer.current === undefined) buffer.current = new SshLogBuffer()
  const [version, setVersion] = useState(0)
  const awaitingReplay = useRef(false)
  const lastRequestedOffset = useRef(0)

  const targeted = view.target !== undefined
  const isProxy = view.target?.mode === 'proxy'
  const archived = task.archivedAt !== undefined
  const active = !isProxy && isSshRunActive(view.phase)
  const pending = summary?.logs?.[task.id]

  // Reset panel-local form, draft and error state when the reused detail panel switches cards.
  useEffect(() => {
    setEditing(false)
    setSaving(false)
    setCancelling(false)
    setSending(false)
    setQueuedLocal(false)
    setText('')
    setError(undefined)
  }, [task.id])

  // Close the target editor when a run becomes active or the card is archived.
  useEffect(() => {
    if (active || archived) setEditing(false)
  }, [active, archived])

  // Every control writes through board dispatch and surfaces refusals instead of failing silently.
  const send = async (request: TaskBoardExtensionActionRequest): Promise<boolean> => {
    setError(undefined)
    try {
      const accepted = await dispatch(request)
      if (!accepted) {
        const hostReason = getLastBoardError()
        setError(hostReason !== undefined && hostReason !== '' ? t('detail.actionFailed', { error: hostReason }) : t('detail.rejected'))
      }
      return accepted
    } catch (cause) {
      setError(t('detail.actionFailed', { error: messageOf(cause) }))
      return false
    }
  }

  // Opening a panel replays its run from byte zero; a different run or card starts a different buffer.
  useEffect(() => {
    const current = buffer.current
    if (current === undefined) return
    current.reset(view.runId)
    lastRequestedOffset.current = 0
    awaitingReplay.current = targeted && !isProxy && view.runId !== undefined
    setVersion(previous => previous + 1)
    if (!targeted || isProxy) return
    void dispatch({
      extensionId: SSH_EXTENSION_ID,
      action: 'refresh',
      taskId: task.id,
      ...(view.runId === undefined ? {} : { payload: { runId: view.runId } }),
    }).catch(() => {})
  }, [task.id, view.runId, targeted, isProxy])

  // Ignore stale non-zero frames until the byte-zero replay lands, then page remaining
  // settled log windows by offset.
  useEffect(() => {
    const current = buffer.current
    if (current === undefined || pending === undefined || isProxy) return
    if (view.runId !== undefined && pending.runId !== view.runId) return
    if (awaitingReplay.current) {
      if (pending.baseOffset > 0) return
      awaitingReplay.current = false
    }
    if (current.append(pending)) setVersion(previous => previous + 1)
    if (
      pending.hasMore === true
      && !active
      && view.runId !== undefined
      && pending.endOffset > lastRequestedOffset.current
      && pending.endOffset < AUTO_PAGE_MAX_BYTES
    ) {
      lastRequestedOffset.current = pending.endOffset
      void dispatch({
        extensionId: SSH_EXTENSION_ID,
        action: 'refresh',
        taskId: task.id,
        payload: { runId: view.runId, offset: pending.endOffset },
      }).catch(() => {})
    }
  }, [pending, isProxy, active, task.id, view.runId, dispatch])

  // Clear the optimistic queued chip once the run is inactive or the ledger owns the instruction.
  useEffect(() => {
    if (!active || view.pending !== undefined) setQueuedLocal(false)
  }, [active, view.pending])

  const hasQueuedFollowUp = view.pending !== undefined || (queuedLocal && active)

  const saveTarget = async (target: SshTarget): Promise<void> => {
    setSaving(true)
    const accepted = await send({
      extensionId: SSH_EXTENSION_ID,
      action: 'set-target',
      taskId: task.id,
      payload: { target: target as unknown as Record<string, unknown> },
    })
    setSaving(false)
    if (accepted) setEditing(false)
  }

  const cancelRun = async (): Promise<void> => {
    setCancelling(true)
    await send({ extensionId: SSH_EXTENSION_ID, action: 'cancel', taskId: task.id })
    setCancelling(false)
  }

  const submitFollowUp = async (): Promise<void> => {
    if (text.trim() === '') return
    setSending(true)
    const accepted = await send({
      extensionId: SSH_EXTENSION_ID,
      action: 'follow-up',
      taskId: task.id,
      payload: { text },
    })
    setSending(false)
    if (!accepted) return
    setText('')
    if (active) setQueuedLocal(true)
  }

  // Without a mounted host half no summary can arrive, so controls must not write into an unserved surface.
  if (hostHalf === 'unmounted') {
    return (
      <section className={css.section} data-dsh-plugin={PLUGIN_ATTR} data-dsh-part="unmounted">
        <p className={css.meta}>{t('detail.hostHalfMissing')}</p>
      </section>
    )
  }

  if (!targeted) {
    if (archived) return null
    return (
      <section className={css.section} data-dsh-plugin={PLUGIN_ATTR} data-dsh-part="target">
        <h4 className={css.sectionTitle}>{t('detail.setTarget')}</h4>
        <SshTargetForm
          key={task.id}
          initial={draftOf(undefined, summary?.defaults)}
          hosts={summary?.hosts ?? []}
          saving={saving}
          submitLabel={saving ? t('detail.saving') : t('detail.save')}
          onSubmit={target => { void saveTarget(target) }}
        />
        {error !== undefined && <p className={css.formError} role="alert">{error}</p>}
      </section>
    )
  }

  const target = view.target as SshTarget
  const parts = targetSummaryParts(target)
  const lastRun = view.lastRun
  const canEditTarget = !active && !archived
  // Follow-ups are offered only for direct cards that are active or have run, so an idle
  // card's initial prompt is not overwritten on first launch.
  const canFollowUp = !isProxy && !archived && (active || lastRun !== undefined)
  const untracked = summary?.runs?.find(run => run.taskId === task.id)?.untrackedFiles ?? 0
  return (
    <section className={css.section} data-dsh-plugin={PLUGIN_ATTR} data-dsh-part="run">
      <div className={css.head}>
        <h4 className={css.sectionTitle}>{t('detail.target')}</h4>
        {!isProxy && (
          <span className={css.statePill} data-run={view.phase}>{t(phaseKey(view.phase))}</span>
        )}
        {canEditTarget && (
          <button type="button" className={css.linkButton} onClick={() => setEditing(current => !current)}>
            {t(editing ? 'detail.cancelEdit' : 'detail.editTarget')}
          </button>
        )}
      </div>
      {!editing && (
        <div className={css.head}>
          <p className={css.targetLine} title={parts.workspace}>
            {t('detail.targetSummary', {
              host: parts.host,
              agent: isProxy ? t('detail.mode.proxy') : agentLabel(parts.agent),
              workspace: parts.workspace,
            })}
          </p>
          {isProxy && <HelpHint content={t('detail.modeHintProxy')} label={'? ' + t('detail.mode')} />}
        </div>
      )}
      {editing && canEditTarget && (
        <SshTargetForm
          key={`${task.id}:edit`}
          initial={draftOf(target, summary?.defaults)}
          hosts={summary?.hosts ?? []}
          unknownHost={(summary?.hosts ?? []).some(host => host.alias === target.host) ? undefined : target.host}
          saving={saving}
          submitLabel={saving ? t('detail.saving') : t('detail.save')}
          onCancel={() => setEditing(false)}
          onSubmit={next => { void saveTarget(next) }}
        />
      )}

      {!isProxy && !active && lastRun?.error !== undefined && <p className={css.formError}>{lastRun.error}</p>}
      {!isProxy && lastRun?.branch !== undefined && <p className={css.meta}>{t('detail.branch', { branch: lastRun.branch })}</p>}
      {!isProxy && untracked > 0 && <p className={css.meta}>{t('detail.untrackedFiles', { count: String(untracked) })}</p>}
      {!isProxy && !active && lastRun?.summary !== undefined && lastRun.summary !== '' && (
        <p className={css.summary} title={lastRun.summary}>{lastRun.summary}</p>
      )}

      {!isProxy && (
        <SshLogView
          buffer={buffer.current as SshLogBuffer}
          version={version}
          live={view.phase === 'running'}
          resetKey={`${task.id}:${view.runId ?? ''}`}
          labels={{
            empty: t('detail.logEmpty'),
            truncated: t('detail.logTruncated'),
            latest: t('detail.logLatest'),
            name: t('detail.log'),
          }}
        />
      )}

      {(canFollowUp || (!isProxy && active && !archived)) && (
        <div className={css.actions}>
          {canFollowUp && (
            <textarea
              className={css.followUp}
              aria-label={t('detail.followUp')}
              placeholder={t('detail.followUpPlaceholder')}
              rows={2}
              value={text}
              disabled={sending}
              onChange={event => setText(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  void submitFollowUp()
                }
              }}
            />
          )}
          <div className={css.actionRow}>
            {hasQueuedFollowUp && <span className={css.queuedChip}>{t('detail.followUpQueued')}</span>}
            {active && !archived && (
              <button type="button" className={css.ghostButton} onClick={() => { void cancelRun() }} disabled={cancelling}>
                {t(cancelling ? 'detail.cancelling' : 'detail.cancel')}
              </button>
            )}
            {canFollowUp && (
              <button
                type="button"
                className={css.primaryButton}
                onClick={() => { void submitFollowUp() }}
                disabled={sending || text.trim() === ''}
              >
                {t('detail.followUpSend')}
              </button>
            )}
          </div>
          {error !== undefined && <p className={css.formError} role="alert">{error}</p>}
        </div>
      )}
      {!canFollowUp && !(active && !archived) && error !== undefined && (
        <p className={css.formError} role="alert">{error}</p>
      )}
    </section>
  )
}
