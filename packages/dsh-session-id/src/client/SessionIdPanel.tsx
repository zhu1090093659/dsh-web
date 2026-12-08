/** Modal listing every session id; the injected list snapshot keeps it current. */
import { useEffect, useRef, useSyncExternalStore, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { mainViewSessionId } from './main-session.ts'
import { CheckIcon, CopyIcon, CloseIcon } from './icons.tsx'
import { SESSION_ID_PART_COPY, SESSION_ID_PART_PANEL, SESSION_ID_PART_ROW, SESSION_ID_PART_SEARCH, SESSION_ID_PLUGIN_ATTR } from './semantic.ts'
import css from './session-id.module.css'

export type SessionListReadSource = {
  getSnapshot(): SessionListState
  subscribe(fn: () => void): () => void
}

export type SessionIdPanelProps = PropsLocale<'session-id'> & {
  list: SessionListReadSource
  onClose: () => void
}

function sortSessions(list: SessionListState): SessionSummary[] {
  const rows = list.ids
    .map(id => list.byId[id])
    .filter((row): row is SessionSummary => row !== undefined)
  return [...rows].sort((a, b) => {
    if (a.blank !== b.blank) return a.blank ? 1 : -1
    return b.updatedAt - a.updatedAt
  })
}

function SessionRow({ session, current, t }: {
  session: SessionSummary
  current: string | undefined
  t: PropsLocale<'session-id'>['t']
}) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const idleTimer = useRef<number | undefined>(undefined)
  const active = session.id === current
  const title = session.displayTitle || session.id

  // Do not leave the previous copy's reset timer running after unmount.
  useEffect(() => {
    return () => { window.clearTimeout(idleTimer.current) }
  }, [])

  const handleCopy = (): void => {
    // Rapid copies must keep only the newest reset timer.
    window.clearTimeout(idleTimer.current)
    // Clipboard writes stay gesture-driven; failures are actionable without permission prompts or retries.
    void writeClipboard(session.id).then((ok) => {
      if (ok) {
        setStatus('copied')
        idleTimer.current = window.setTimeout(() => { setStatus('idle') }, 1200)
      } else {
        setStatus('failed')
      }
    }).catch(() => {
      setStatus('failed')
    })
  }

  const copyLabel = status === 'copied' ? t('panel.copied')
    : status === 'failed' ? t('panel.copyFailed') : t('panel.copy')

  return (
    <div className={css.row} data-dsh-part={SESSION_ID_PART_ROW}>
      <span className={css.rowInfo}>
        <span className={`${css.rowTitle}${active ? ` ${css.rowActive}` : ''}`} title={title}>
          {title}
        </span>
        {active && <span className={css.rowMeta}>{t('panel.current')}</span>}
        <span className={css.rowId} title={session.id}>{session.id}</span>
      </span>
      <button
        type="button"
        className={css.copyButton}
        data-dsh-part={SESSION_ID_PART_COPY}
        data-copied={status === 'copied' ? 'true' : undefined}
        data-failed={status === 'failed' ? 'true' : undefined}
        aria-label={`${copyLabel} ${session.id}`}
        onClick={handleCopy}
      >
        {status === 'copied' ? <CheckIcon className={css.iconSmall} /> : <CopyIcon className={css.iconSmall} />}
        {copyLabel}
      </button>
    </div>
  )
}

export function SessionIdPanel({ list, onClose, t }: SessionIdPanelProps) {
  const snapshot = useSyncExternalStore(list.subscribe, list.getSnapshot)
  const sorted = sortSessions(snapshot)
  // Main-view ownership replaces the removed global selection.
  const currentId = mainViewSessionId(snapshot.byId)
  const [search, setSearch] = useState('')

  const query = search.trim().toLowerCase()
  const rows = query === ''
    ? sorted
    : sorted.filter(row => row.displayTitle.toLowerCase().includes(query) || row.id.toLowerCase().includes(query))

  return (
    <div className={css.overlay} role="presentation" data-dsh-plugin={SESSION_ID_PLUGIN_ATTR}>
      <div className={css.mask} aria-hidden="true" onClick={onClose} />
      <div className={css.panel} data-dsh-part={SESSION_ID_PART_PANEL} role="dialog" aria-modal="true" aria-label={t('panel.title')}>
        <div className={css.header}>
          <div className={css.heading}>
            <h2 className={css.title}>{t('panel.title')}</h2>
          </div>
          <button
            type="button"
            className={css.closeButton}
            aria-label={t('panel.close')}
            onClick={onClose}
          >
            <CloseIcon className={css.icon} />
          </button>
        </div>
        <input
          type="search"
          className={css.search}
          data-dsh-part={SESSION_ID_PART_SEARCH}
          placeholder={t('panel.search.placeholder')}
          aria-label={t('panel.search.aria')}
          value={search}
          onChange={(event) => { setSearch(event.target.value) }}
        />
        {rows.length === 0 ? (
          <div className={css.empty}>{query === '' ? t('panel.empty') : t('panel.noMatches')}</div>
        ) : (
          <div className={css.list}>
            {rows.map(row => (
              <SessionRow key={row.id} session={row} current={currentId} t={t} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
