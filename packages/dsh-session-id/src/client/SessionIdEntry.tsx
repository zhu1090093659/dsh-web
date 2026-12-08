/** Icon-only sidebar footer trigger that opens the session-id panel. */
import { useState } from 'react'
import { createPortal } from 'react-dom'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SessionIdPanel, type SessionListReadSource } from './SessionIdPanel.tsx'
import { SESSION_ID_PART_ENTRY, SESSION_ID_PLUGIN_ATTR } from './semantic.ts'
import { SessionIdIcon } from './icons.tsx'
import css from './session-id.module.css'

export type SessionIdEntryProps = PropsLocale<'session-id'> & {
  wide: boolean
  list: SessionListReadSource
}

export function SessionIdEntry({ wide, list, t }: SessionIdEntryProps) {
  const [open, setOpen] = useState(false)

  const trigger = (
    <button
      type="button"
      className={css.trigger}
      data-dsh-plugin={SESSION_ID_PLUGIN_ATTR}
      data-dsh-part={SESSION_ID_PART_ENTRY}
      data-wide={wide ? 'wide' : 'rail'}
      aria-label={t('entry.label')}
      title={t('entry.label')}
      onClick={() => { setOpen(true) }}
    >
      <SessionIdIcon />
    </button>
  )

  return (
    <>
      {trigger}
      {open && createPortal(
        <SessionIdPanel list={list} onClose={() => { setOpen(false) }} t={t} />,
        document.body,
      )}
    </>
  )
}
