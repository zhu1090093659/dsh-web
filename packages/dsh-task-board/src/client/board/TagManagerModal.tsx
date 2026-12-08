import { useId, useMemo, useState } from 'react'
import type { BoardController } from '../../core/controller.ts'
import { TAG_NAME_MAX_LENGTH, collectKnownTags, type TaskRecord } from '../../core/tasks.ts'
import { cleanupCandidates, type TagCleanupCandidate } from '../../core/use-cases/task-tag.ts'
import { t } from '../locales.ts'
import css from '../board.module.css'
import { ConfirmDialog } from './ConfirmDialog.tsx'
import { IconClose } from './icons.tsx'
import { useDialog, usePresence, type OverlayPhase } from './overlay.tsx'

const CLEANUP_THRESHOLD_DEFAULT = 5
const CLEANUP_THRESHOLD_MIN = 1
const CLEANUP_THRESHOLD_MAX = 99

export interface TagUsage {
  name: string
  promptPrefix?: string
  count: number
}

export function tagUsage(tasks: readonly TaskRecord[]): TagUsage[] {
  const counts = new Map<string, number>()
  for (const task of tasks) {
    for (const tag of task.tags ?? []) counts.set(tag.name, (counts.get(tag.name) ?? 0) + 1)
  }
  return collectKnownTags(tasks).map(tag => ({
    name: tag.name,
    ...(tag.promptPrefix === undefined ? {} : { promptPrefix: tag.promptPrefix }),
    count: counts.get(tag.name) ?? 0,
  }))
}

function cleanupThreshold(typed: string): number {
  const value = Number(typed)
  if (!Number.isFinite(value)) return Number.NaN
  return Math.min(CLEANUP_THRESHOLD_MAX, Math.max(CLEANUP_THRESHOLD_MIN, value))
}

function cleanupMessage(candidates: readonly TagCleanupCandidate[]): string {
  return t('tags.cleanupConfirm', {
    count: String(candidates.length),
    names: candidates.map(candidate => candidate.name + ' (' + candidate.count + ')').join(', '),
  })
}

export interface TagManagerModalProps {
  controller: BoardController
  onClose: () => void
  phase?: OverlayPhase
}

export function TagManagerModal({ controller, onClose, phase = 'open' }: TagManagerModalProps) {
  const [editing, setEditing] = useState<string | undefined>(undefined)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [confirmDelete, setConfirmDelete] = useState<string | undefined>(undefined)
  const [confirmCleanup, setConfirmCleanup] = useState<TagCleanupCandidate[] | undefined>(undefined)
  const [threshold, setThreshold] = useState(String(CLEANUP_THRESHOLD_DEFAULT))
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const ruleId = useId()
  const ruleText = `${t('tags.hint')}\n\n${t('tags.cleanupHint')}`
  const confirmPresence = usePresence(confirmDelete !== undefined)
  const cleanupPresence = usePresence(confirmCleanup !== undefined)
  const dismiss = (): void => {
    if (editing !== undefined) {
      setEditing(undefined)
      setError(undefined)
      return
    }
    onClose()
  }
  const dialog = useDialog<HTMLDivElement>(dismiss, phase)
  const snapshot = controller.getSnapshot()
  const rows = useMemo(() => tagUsage(snapshot.tasks), [snapshot.tasks])
  const deleting = rows.find(row => row.name === confirmDelete)
  const mergesInto = editing === undefined ? undefined : rows.find(row => row.name === draft.trim() && row.name !== editing)

  const startRename = (row: TagUsage): void => {
    setEditing(row.name)
    setDraft(row.name)
    setError(undefined)
  }

  const submitRename = async (from: string): Promise<void> => {
    const to = draft.trim()
    if (to === '' || to === from) {
      setEditing(undefined)
      return
    }
    setBusy(true)
    setError(undefined)
    const accepted = await controller.renameTag(from, to)
    setBusy(false)
    if (accepted) {
      setEditing(undefined)
      return
    }
    setError(controller.getSnapshot().transportError ?? t('tags.renameFailed'))
  }

  const remove = async (name: string): Promise<void> => {
    setBusy(true)
    setError(undefined)
    const accepted = await controller.deleteTag(name)
    setBusy(false)
    if (!accepted) setError(controller.getSnapshot().transportError ?? t('tags.deleteFailed'))
  }

  const startCleanup = (): void => {
    setError(undefined)
    setNotice(undefined)
    const candidates = cleanupCandidates(controller.getSnapshot().tasks, cleanupThreshold(threshold))
    if (candidates.length === 0) {
      setNotice(t('tags.cleanupEmpty'))
      return
    }
    setConfirmCleanup(candidates)
  }

  const clearLabels = async (candidates: readonly TagCleanupCandidate[]): Promise<void> => {
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    let failed = 0
    for (const candidate of candidates) {
      const accepted = await controller.deleteTag(candidate.name)
      if (!accepted) failed += 1
    }
    setBusy(false)
    if (failed > 0) setError(t('tags.cleanupFailed', { count: String(failed) }))
  }

  return (
    <>
      <div className={css.modalBackdrop} data-state={phase} onMouseDown={dialog.onMouseDown}>
        <div
          ref={dialog.attach}
          className={css.modal}
          role="dialog"
          aria-modal="true"
          aria-label={t('tags.title')}
          tabIndex={-1}
        >
          <header className={css.modalHeader}>
            <h2 className={css.modalTitle}>{t('tags.title')}</h2>
            {/* The clear control belongs to the whole ledger, not to the row above
                it, so it lives in the card's corner instead of after the list. Its
                rule rides on the `?` as a real bubble rather than a native title:
                Electron did not paint the title here, the bubble also answers
                keyboard focus, and it is the element aria-describedby names. */}
            <div className={css.tagCleanup}>
              <div className={css.helpTipWrap}>
                <button
                  type="button"
                  className={css.helpButton}
                  aria-label={t('tags.help')}
                  aria-describedby={ruleId}
                >
                  ?
                </button>
                <span id={ruleId} className={css.helpTip} role="tooltip">{ruleText}</span>
              </div>
              <label className={css.scheduleZone}>
                <span>{t('tags.cleanupThreshold')}</span>
                <input
                  className={css.input + ' ' + css.tagCleanupInput}
                  type="number"
                  min={CLEANUP_THRESHOLD_MIN}
                  max={CLEANUP_THRESHOLD_MAX}
                  step={1}
                  inputMode="numeric"
                  value={threshold}
                  disabled={busy}
                  aria-label={t('tags.cleanupThreshold')}
                  onChange={event => {
                    setThreshold(event.target.value)
                    setNotice(undefined)
                    setError(undefined)
                  }}
                />
              </label>
              <button type="button" className={css.ghostButton} disabled={busy} onClick={startCleanup}>
                {t('tags.cleanup')}
              </button>
            </div>
            <button
              type="button"
              className={css.iconButton}
              aria-label={t('detail.close')}
              title={t('detail.close')}
              onClick={onClose}
            >
              <IconClose size={16} />
            </button>
          </header>

          <div className={css.modalBody}>
            {notice !== undefined && <p className={css.tagCleanupNotice} role="status">{notice}</p>}
            {rows.length === 0
              ? <p className={css.detailText}>{t('tags.empty')}</p>
              : (
                <ul className={css.tagManageList}>
                  {rows.map(row => (
                    <li key={row.name} className={css.tagManageRow}>
                      {editing === row.name
                        ? (
                          <>
                            <input
                              className={css.input + ' ' + css.tagManageInput}
                              value={draft}
                              maxLength={TAG_NAME_MAX_LENGTH}
                              spellCheck={false}
                              aria-label={t('tags.renameLabel', { name: row.name })}
                              onChange={event => { setDraft(event.target.value); setError(undefined) }}
                              onKeyDown={event => {
                                if (event.key === 'Enter') void submitRename(row.name)
                              }}
                            />
                            <button
                              type="button"
                              className={css.primaryButton}
                              disabled={busy || draft.trim() === ''}
                              onClick={() => { void submitRename(row.name) }}
                            >
                              {t('tags.save')}
                            </button>
                            <button
                              type="button"
                              className={css.ghostButton}
                              disabled={busy}
                              onClick={() => { setEditing(undefined); setError(undefined) }}
                            >
                              {t('new.cancel')}
                            </button>
                          </>
                          )
                        : (
                          <>
                            <span className={css.tagManageName}>{row.name}</span>
                            <span className={css.tagManageCount}>{t('tags.usage', { count: String(row.count) })}</span>
                            <button
                              type="button"
                              className={css.ghostButton}
                              disabled={busy}
                              onClick={() => { startRename(row) }}
                            >
                              {t('tags.rename')}
                            </button>
                            <button
                              type="button"
                              className={css.ghostButton}
                              disabled={busy}
                              onClick={() => { setConfirmDelete(row.name) }}
                            >
                              {t('tags.delete')}
                            </button>
                          </>
                          )}
                      {editing === row.name && mergesInto !== undefined && (
                        <span className={css.tagManageMerge}>{t('tags.mergeHint', { name: mergesInto.name })}</span>
                      )}
                    </li>
                  ))}
                </ul>
                )}
            {error !== undefined && <p className={css.formError}>{error}</p>}
          </div>

          <footer className={css.modalFooter}>
            <button type="button" className={css.ghostButton} onClick={onClose}>{t('tags.done')}</button>
          </footer>
        </div>
      </div>

      {confirmPresence.mounted && deleting !== undefined && (
        <ConfirmDialog
          title={t('tags.deleteTitle')}
          message={t('tags.deleteConfirm', { name: deleting.name, count: String(deleting.count) })}
          confirmLabel={t('tags.deleteOk')}
          danger
          phase={confirmPresence.phase}
          onCancel={() => { setConfirmDelete(undefined) }}
          onConfirm={() => {
            setConfirmDelete(undefined)
            void remove(deleting.name)
          }}
        />
      )}

      {cleanupPresence.mounted && confirmCleanup !== undefined && (
        <ConfirmDialog
          title={t('tags.cleanupTitle')}
          message={cleanupMessage(confirmCleanup)}
          confirmLabel={t('tags.cleanupOk')}
          danger
          phase={cleanupPresence.phase}
          onCancel={() => { setConfirmCleanup(undefined) }}
          onConfirm={() => {
            const judged = confirmCleanup
            setConfirmCleanup(undefined)
            void clearLabels(judged)
          }}
        />
      )}
    </>
  )
}
