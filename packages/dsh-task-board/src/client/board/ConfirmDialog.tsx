import { t } from '../locales.ts'
import css from '../board.module.css'
import { useDialog, type OverlayPhase } from './overlay.tsx'

export interface ConfirmDialogProps {
  title: string
  message: string
  confirmLabel: string
  danger?: boolean
  phase?: OverlayPhase
  onCancel: () => void
  onConfirm: () => void
}

export function ConfirmDialog({ title, message, confirmLabel, danger, phase = 'open', onCancel, onConfirm }: ConfirmDialogProps) {
  const dialog = useDialog<HTMLDivElement>(onCancel, phase)
  return (
    <div className={css.modalBackdrop} data-state={phase} onMouseDown={dialog.onMouseDown}>
      <div ref={dialog.attach} className={css.modal} role="alertdialog" aria-modal="true" aria-label={title} tabIndex={-1}>
        <h2 className={css.modalTitle}>{title}</h2>
        <p className={css.confirmMessage}>{message}</p>
        <footer className={css.modalFooter}>
          <button type="button" className={css.ghostButton} onClick={onCancel}>
            {t('delete.cancel')}
          </button>
          <button
            type="button"
            className={danger ? css.dangerButton : css.primaryButton}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </footer>
      </div>
    </div>
  )
}
