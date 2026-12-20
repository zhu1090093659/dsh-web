import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { HARNESS_PROMPT_MAX_LENGTH } from '../protocol.ts'
import type {
  HarnessLiveSessionView,
  HarnessPermissionOption,
  HarnessSessionStatus,
  HarnessToolStatus,
  HarnessToolView,
  HarnessTranscriptEntry,
} from '../protocol.ts'
import { t } from './locales.ts'
import type { HarnessLiveActions } from './harness-live.ts'
import css from './harness-live.module.css'

export interface HarnessLiveTranscriptProps {
  session: HarnessLiveSessionView
  actions?: HarnessLiveActions
  error?: string
}

export function harnessStatusLabel(status: HarnessSessionStatus): string {
  switch (status) {
    case 'starting': return t('harness.status.starting')
    case 'idle': return t('harness.status.idle')
    case 'running': return t('harness.status.running')
    case 'waiting-permission': return t('harness.status.waitingPermission')
    case 'closed': return t('harness.status.closed')
    case 'failed': return t('harness.status.failed')
    default: return String(status)
  }
}

export function harnessRuntimeLabel(session: Pick<HarnessLiveSessionView, 'protocol' | 'transport'>): string {
  if (session.protocol === 'acp') return t('harness.protocol.acp')
  if (session.protocol === 'claude-stream-json') return t('harness.protocol.claudeStreamJson')
  if (session.protocol === 'codex-app-server') return t('harness.protocol.codexAppServer')
  if (session.protocol !== undefined) return session.protocol
  return session.transport === 'ssh' ? t('harness.form.transportSsh') : t('harness.form.transportLocal')
}

export function harnessPermissionOptionLabel(option: HarnessPermissionOption): string {
  switch (option.kind) {
    case 'allow_once': return t('harness.live.allowOnce')
    case 'allow_always': return t('harness.live.allowAlways')
    case 'reject_once': return t('harness.live.rejectOnce')
    case 'reject_always': return t('harness.live.rejectAlways')
    default: return option.name !== '' ? option.name : option.optionId
  }
}

function statusClass(status: HarnessSessionStatus): string {
  switch (status) {
    case 'starting':
    case 'waiting-permission': return css.statusWaitingPermission
    case 'running': return css.statusRunning
    case 'idle': return css.statusIdle
    case 'failed': return css.statusFailed
    default: return ''
  }
}

function toolGlyph(status: HarnessToolStatus | undefined): string {
  switch (status) {
    case 'pending': return '○'
    case 'in_progress': return '◐'
    case 'completed': return '●'
    case 'failed': return '×'
    default: return '?'
  }
}

function toolGlyphClass(status: HarnessToolStatus | undefined): string {
  switch (status) {
    case 'pending': return css.glyphPending
    case 'in_progress': return css.glyphInProgress
    case 'completed': return css.glyphCompleted
    case 'failed': return css.glyphFailed
    default: return css.glyphUnknown
  }
}

function ToolEntry({ entry, tool }: { entry: HarnessTranscriptEntry; tool: HarnessToolView | undefined }): ReactNode {
  const title = tool?.title ?? entry.text
  return (
    <div className={css.toolEntry} data-dsh-part="harness-live-entry" data-kind="tool">
      <div className={css.toolHead}>
        <span className={css.toolGlyph + ' ' + toolGlyphClass(tool?.status)} aria-hidden="true">{toolGlyph(tool?.status)}</span>
        <span className={css.toolTitle}>{title === '' ? t('harness.live.tool') : title}</span>
        {tool?.kind === undefined || tool.kind === '' ? null : <span className={css.toolKind}>{tool.kind}</span>}
      </div>
      {tool?.summary === undefined || tool.summary === '' ? null : <p className={css.toolSummary}>{tool.summary}</p>}
      {tool?.content === undefined || tool.content === '' ? null : <pre className={css.toolContent}>{tool.content}</pre>}
    </div>
  )
}

function TranscriptEntry({ entry }: { entry: HarnessTranscriptEntry }): ReactNode {
  if (entry.kind === 'user') {
    return (
      <div className={css.entry} data-dsh-part="harness-live-entry" data-kind="user">
        <span className={css.entryRole}>{t('harness.live.you')}</span>
        <p className={css.entryText}>{entry.text}</p>
      </div>
    )
  }
  if (entry.kind === 'assistant') {
    return (
      <div className={css.entry} data-dsh-part="harness-live-entry" data-kind="assistant">
        <span className={css.entryRole}>{t('harness.live.assistant')}</span>
        <p className={css.entryText}>{entry.text}</p>
      </div>
    )
  }
  if (entry.kind === 'thought') {
    return (
      <details className={css.thought} data-dsh-part="harness-live-entry" data-kind="thought">
        <summary>{t('harness.live.thought')}</summary>
        <p className={css.entryText}>{entry.text}</p>
      </details>
    )
  }
  if (entry.kind === 'tool') return <ToolEntry entry={entry} tool={entry.tool} />
  if (entry.kind === 'error') {
    return <p className={css.errorEntry} data-dsh-part="harness-live-entry" data-kind="error" role="alert">{entry.text}</p>
  }
  if (entry.kind === 'status') {
    return <p className={css.statusEntry} data-dsh-part="harness-live-entry" data-kind="status">{entry.text}</p>
  }
  return <p className={css.statusEntry} data-dsh-part="harness-live-entry">{entry.text}</p>
}

export function HarnessLiveTranscript({ session, actions, error }: HarnessLiveTranscriptProps): ReactNode {
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState<string | undefined>(undefined)
  const [localError, setLocalError] = useState<string | undefined>(undefined)

  useEffect(() => {
    setDraft('')
    setLocalError(undefined)
  }, [session.id])

  const permission = session.permission
  const entries = session.transcript
  const canFollowUp = session.status === 'idle' && session.canFollowUp === true
  const hasActiveTurn = session.activeTurn !== undefined || session.status === 'running'
  const canClose = session.status !== 'closed' && session.status !== 'failed'
  const shownError = localError ?? error

  const runAction = async (key: string, action: () => unknown): Promise<boolean> => {
    if (actions === undefined) return false
    setPending(key)
    setLocalError(undefined)
    try {
      const result = await action()
      return result !== false
    } catch (failure) {
      setLocalError(failure instanceof Error && failure.message !== '' ? failure.message : t('harness.live.actionFailed'))
      return false
    } finally {
      setPending(undefined)
    }
  }

  const submit = async (): Promise<void> => {
    const text = draft.trim()
    if (actions === undefined || !canFollowUp || text === '') return
    const ok = await runAction('send', () => actions.send(session.id, text))
    if (ok) setDraft('')
  }

  const respond = async (optionId: string): Promise<void> => {
    if (actions === undefined || permission === undefined) return
    await runAction('permission:' + optionId, () => actions.respond(session.id, permission.requestId, optionId))
  }

  return (
    <section className={css.root} data-dsh-part="harness-live" data-status={session.status}>
      <header className={css.header}>
        <div className={css.headMain}>
          <span className={css.profileName}>{session.profileName}</span>
          <span className={css.statusBadge + (statusClass(session.status) === '' ? '' : ' ' + statusClass(session.status))} data-status={session.status}>
            {harnessStatusLabel(session.status)}
          </span>
        </div>
        <div className={css.headMeta}>
          <span>{harnessRuntimeLabel(session)}</span>
          {session.model === undefined || session.model === '' ? null : <span>{session.model}</span>}
          {session.reasoningEffort === undefined || session.reasoningEffort === '' ? null : <span>{session.reasoningEffort}</span>}
          {session.activationName === undefined || session.activationName === '' ? null : <span>{session.activationName}</span>}
        </div>
      </header>
      {session.lastError === undefined || session.lastError === '' ? null : <p className={css.errorEntry} role="alert">{session.lastError}</p>}
      <div className={css.transcript}>
        {entries.length === 0 ? <p className={css.emptyNote}>{t('harness.live.noEntries')}</p> : entries.map(entry => <TranscriptEntry key={entry.seq} entry={entry} />)}
      </div>
      {permission === undefined ? null : (
        <div className={css.permission} data-dsh-part="harness-permission" role="group" aria-label={permission.title}>
          <p className={css.permissionTitle}>{permission.title}</p>
          {permission.summary === undefined || permission.summary === '' ? null : <p className={css.permissionSummary}>{permission.summary}</p>}
          <div className={css.permissionActions}>
            {permission.options.map((option) => {
              const reject = option.kind === 'reject_once' || option.kind === 'reject_always'
              const tone = reject ? css.danger : option.kind === 'allow_once' ? css.primary : css.secondary
              return (
                <button
                  key={option.optionId}
                  type="button"
                  className={tone}
                  disabled={actions === undefined || pending !== undefined}
                  onClick={() => { void respond(option.optionId) }}
                >
                  {harnessPermissionOptionLabel(option)}
                </button>
              )
            })}
          </div>
        </div>
      )}
      <footer className={css.controls} data-dsh-part="harness-live-controls">
        <textarea
          className={css.textarea}
          rows={2}
          maxLength={HARNESS_PROMPT_MAX_LENGTH}
          value={draft}
          disabled={!canFollowUp || actions === undefined || pending !== undefined}
          aria-label={t('harness.live.followUp')}
          placeholder={t('harness.live.followUp')}
          onChange={(event) => { setDraft(event.target.value) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              void submit()
            }
          }}
        />
        <div className={css.controlActions}>
          <button
            type="button"
            className={css.primary}
            disabled={!canFollowUp || actions === undefined || pending !== undefined || draft.trim() === ''}
            aria-label={t('harness.live.send')}
            onClick={() => { void submit() }}
          >
            {pending === 'send' ? t('harness.live.sending') : t('harness.live.send')}
          </button>
          {hasActiveTurn ? (
            <button
              type="button"
              className={css.secondary}
              disabled={actions === undefined || pending !== undefined}
              aria-label={t('harness.live.cancel')}
              onClick={() => {
                if (actions === undefined) return
                void runAction('cancel', () => actions.cancel(session.id))
              }}
            >
              {t('harness.live.cancel')}
            </button>
          ) : null}
          {canClose ? (
            <button
              type="button"
              className={css.danger}
              disabled={actions === undefined || pending !== undefined}
              aria-label={t('harness.live.close')}
              onClick={() => {
                if (actions === undefined) return
                void runAction('close', () => actions.close(session.id))
              }}
            >
              {t('harness.live.close')}
            </button>
          ) : null}
        </div>
        {shownError === undefined || shownError === '' ? null : <p className={css.errorText} role="alert">{shownError}</p>}
      </footer>
    </section>
  )
}
