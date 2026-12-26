import { useId, useState, type ReactNode } from 'react'
import { TAG_NAME_MAX_LENGTH, TAG_PROMPT_MAX_LENGTH, TASK_TAG_LIMIT, normalizeTags, type TaskTag } from '../../core/tasks.ts'
import { t } from '../locales.ts'
import { HelpHint } from '../HelpHint.tsx'
import css from '../board.module.css'
import { IconClose, IconPlus } from './icons.tsx'
import { useDialog, usePresence, type OverlayPhase } from './overlay.tsx'

const TAG_NAME_LIST_ID = 'dsh-task-board-tag-names'

export function ModalShell({
  ariaLabel,
  title,
  error,
  pending,
  submitLabel,
  onSubmit,
  onClose,
  secondaryAction,
  phase = 'open',
  children,
}: {
  ariaLabel: string
  title: string
  error: string | undefined
  pending: boolean
  submitLabel: string
  onSubmit: () => void
  onClose: () => void
  secondaryAction?: { label: string; onSubmit: () => void }
  phase?: OverlayPhase
  children: ReactNode
}) {
  const dialog = useDialog<HTMLFormElement>(onClose, phase)
  return (
    <div className={css.modalBackdrop} data-state={phase} onMouseDown={dialog.onMouseDown}>
      <form
        ref={dialog.attach}
        className={css.modal}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        tabIndex={-1}
        onSubmit={event => { event.preventDefault(); onSubmit() }}
      >
        <h2 className={css.modalTitle}>{title}</h2>

        <div className={css.modalBody}>{children}</div>

        {error !== undefined && <p className={css.formError}>{error}</p>}

        <footer className={css.modalFooter}>
          <button type="button" className={css.ghostButton} onClick={onClose}>
            {t('new.cancel')}
          </button>
          {secondaryAction !== undefined && (
            <button
              type="button"
              className={css.ghostButton}
              disabled={pending}
              onClick={secondaryAction.onSubmit}
            >
              {secondaryAction.label}
            </button>
          )}
          <button type="submit" className={css.primaryButton} disabled={pending}>
            {submitLabel}
          </button>
        </footer>
      </form>
    </div>
  )
}

export function CollapsibleSection({
  title,
  summary,
  defaultOpen = false,
  forceOpen = false,
  keepMounted = false,
  children,
}: {
  title: string
  summary?: string | undefined
  defaultOpen?: boolean
  forceOpen?: boolean
  keepMounted?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [openedOnce, setOpenedOnce] = useState(defaultOpen || forceOpen)
  const panelId = useId()
  const expanded = forceOpen || open
  if (expanded && !openedOnce) setOpenedOnce(true)
  const presence = usePresence(expanded)
  const rendered = presence.mounted || (keepMounted && openedOnce)
  const fullLine = summary ?? ''
  return (
    <section className={css.formSection} data-dsh-part="form-section" data-open={expanded ? 'true' : undefined}>
      <button
        type="button"
        className={css.formSectionHeader}
        aria-expanded={expanded}
        aria-controls={panelId}
        title={fullLine === '' ? undefined : fullLine}
        onClick={() => { setOpen(value => !value) }}
      >
        <span className={css.formSectionChevron} aria-hidden="true" />
        <span className={css.formSectionTitle}>{title}</span>
        {!expanded && summary !== undefined && summary !== '' && (
          <span className={css.formSectionSummary}>{summary}</span>
        )}
      </button>
      {rendered && (
        <div
          className={css.formSectionBody}
          id={panelId}
          data-state={presence.mounted ? presence.phase : 'closed'}
          hidden={!presence.mounted}
        >
          {children}
        </div>
      )}
    </section>
  )
}

export function TaskContentFields({
  title,
  description,
  prompt,
  onTitleChange,
  onDescriptionChange,
  onPromptChange,
}: {
  title: string
  description: string
  prompt: string
  onTitleChange: (value: string) => void
  onDescriptionChange: (value: string) => void
  onPromptChange: (value: string) => void
}) {
  return (
    <>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('new.title')}</span>
        <input
          className={css.input}
          value={title}
          autoFocus
          placeholder={t('new.titlePlaceholder')}
          onChange={event => onTitleChange(event.target.value)}
        />
      </label>

      <label className={css.field}>
        <span className={css.fieldLabel}>{t('new.description')}</span>
        <textarea
          className={css.input}
          rows={2}
          value={description}
          placeholder={t('new.descriptionPlaceholder')}
          onChange={event => onDescriptionChange(event.target.value)}
        />
      </label>

      <label className={css.field}>
        <span className={css.fieldLabel}>{t('new.prompt')}</span>
        <textarea
          className={css.input}
          rows={4}
          value={prompt}
          placeholder={t('new.promptPlaceholder')}
          onChange={event => onPromptChange(event.target.value)}
        />
      </label>
    </>
  )
}

export function TaskTagFields({
  tags,
  knownTags,
  onChange,
}: {
  tags: TaskTag[]
  knownTags: TaskTag[]
  onChange: (tags: TaskTag[]) => void
}) {
  const update = (index: number, patch: Partial<TaskTag>): void => {
    onChange(tags.map((tag, position) => (position === index ? { ...tag, ...patch } : tag)))
  }

  return (
    <div className={css.field}>
      <span className={css.labelWithHelp}>
        <span className={css.fieldLabel}>{t('new.tags')}</span>
        <HelpHint content={t('new.tagsHint')} label={`? ${t('new.tags')}`} maxWidth={320} />
      </span>
      {tags.map((tag, index) => (
        <div className={css.tagRow} key={index}>
          <input
            className={css.input}
            list={TAG_NAME_LIST_ID}
            value={tag.name}
            maxLength={TAG_NAME_MAX_LENGTH}
            placeholder={t('new.tagNamePlaceholder')}
            aria-label={t('new.tagName')}
            onChange={(event) => {
              const name = event.target.value
              const known = knownTags.find(candidate => candidate.name === name)
              const adoptsHint = known?.promptPrefix !== undefined && (tag.promptPrefix ?? '').trim() === ''
              update(index, adoptsHint ? { name, promptPrefix: known.promptPrefix } : { name })
            }}
          />
          <input
            className={css.input}
            value={tag.promptPrefix ?? ''}
            maxLength={TAG_PROMPT_MAX_LENGTH}
            placeholder={t('new.tagPromptPlaceholder')}
            aria-label={t('new.tagPrompt')}
            onChange={event => { update(index, { promptPrefix: event.target.value }) }}
          />
          <button
            type="button"
            className={css.iconButton}
            aria-label={t('new.tagRemove', { name: tag.name })}
            onClick={() => { onChange(tags.filter((_, position) => position !== index)) }}
          >
            <IconClose size={14} />
          </button>
        </div>
      ))}
      <datalist id={TAG_NAME_LIST_ID}>
        {knownTags.map(tag => <option key={tag.name} value={tag.name} />)}
      </datalist>
      <button
        type="button"
        className={css.ghostButton + ' ' + css.tagAddButton}
        disabled={tags.length >= TASK_TAG_LIMIT}
        onClick={() => { onChange([...tags, { name: '' }]) }}
      >
        <IconPlus size={14} />
        {t('new.tagAdd')}
      </button>
    </div>
  )
}

export function cleanTags(tags: readonly TaskTag[]): TaskTag[] {
  return normalizeTags(tags) ?? []
}
