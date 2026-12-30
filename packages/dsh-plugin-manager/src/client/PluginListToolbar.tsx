// The official page checks each registry package and marks single rows; this provides list-level batch update, update-ignore and restart flow.

import { useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PluginBatchUpdateResult, PluginUpdateItem, RestartMode, RestartPlanWire } from '../core/protocol.ts'
import { applicableUpdates, ignoredUpdates, thirdPartyUpdates, unignoredUpdates, type IgnoredPluginUpdate } from '../core/updates.ts'
import { displayMinimumVersion } from '../core/version.ts'
import { forgetIgnoredUpdate, loadIgnoredUpdates, rememberIgnoredUpdate } from './ignored-updates.ts'
import { dshGateOf } from './PluginUpdatePatch.tsx'
import { HelpHint } from './HelpHint.tsx'
import css from './plugin-manager.module.css'

export interface PluginListToolbarInjected {
  isLoopback: boolean
  checkUpdates: () => Promise<PluginUpdateItem[]>
  updateAll: (ids: string[], onRow?: (row: UpdateCursor) => void) => Promise<PluginBatchUpdateResult>
  // Read the plan first so confirmation names the exact restart consequence without side effects.
  restartPlan: () => Promise<RestartPlanWire>
  restart: () => Promise<RestartMode>
}

export type PluginListToolbarProps =
  & PropsLocale<'settings.pluginManager'>
  & PluginListToolbarInjected

function messageOf(error: unknown): string {
  if (error instanceof AggregateError) {
    const details = error.errors.map(messageOf).join('; ')
    return details === '' ? error.message : `${error.message}: ${details}`
  }
  return error instanceof Error ? error.message : String(error)
}

type Translate = PluginListToolbarProps['t']

function planCopy(plan: RestartPlanWire | undefined, t: Translate): string {
  if (plan?.mode === 'systemd') return t('restartPlanSystemd', { unit: plan.unit })
  if (plan?.mode === 'shell') return t('restartPlanShell')
  if (plan?.mode === 'desktop') return t('restartPlanDesktop')
  if (plan?.mode === 'manual') return t('restartPlanManual')
  return t('restartPlanRelaunch')
}

export interface UpdateCursor {
  id: string
  index: number
  total: number
}

type Phase = 'idle' | 'checking' | 'updating'

type Panel = 'none' | 'list' | 'restart'

export function PluginListToolbar(props: PluginListToolbarProps) {
  const { t, isLoopback, checkUpdates, updateAll, restartPlan, restart } = props

  const [phase, setPhase] = useState<Phase>('idle')
  const [checked, setChecked] = useState(false)
  const [rows, setRows] = useState<PluginUpdateItem[]>([])
  const [ignored, setIgnored] = useState<IgnoredPluginUpdate[]>(() => loadIgnoredUpdates())
  const [applied, setApplied] = useState<string[]>([])
  // Restart-required rows remain applied results, not failures.
  const [restartRequired, setRestartRequired] = useState<{ id: string; version: string }[]>([])
  // Per-row refusals stay visible; only a whole-call failure reaches the alert.
  const [failures, setFailures] = useState<{ id: string; error: string }[]>([])
  const [cursor, setCursor] = useState<{ name: string; index: number; total: number } | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [panel, setPanel] = useState<Panel>('none')
  const [plan, setPlan] = useState<RestartPlanWire | undefined>(undefined)
  const [restartMode, setRestartMode] = useState<RestartMode | undefined>(undefined)
  // A synchronous guard prevents same-frame double activation.
  const busyRef = useRef(false)

  const visibleRows = unignoredUpdates(rows, ignored)
  const ignoredRows = ignoredUpdates(rows, ignored)
  const pending = applicableUpdates(visibleRows)

  useEffect(() => {
    if (panel === 'none') return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setPanel('none')
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [panel])

  const onCheck = (): void => {
    if (busyRef.current) return
    busyRef.current = true
    setPhase('checking')
    setError(undefined)
    setRestartMode(undefined)
    // Re-read ignore rules so the per-plugin block and toolbar stay consistent.
    setIgnored(loadIgnoredUpdates())
    void checkUpdates().then(items => {
      const thirdParty = thirdPartyUpdates(items)
      setRows(thirdParty)
      setApplied([])
      setRestartRequired([])
      setFailures([])
      setChecked(true)
      setPanel('list')
    }).catch(reason => {
      setError(t('failed', { reason: messageOf(reason) }))
      setPanel('list')
    }).finally(() => {
      busyRef.current = false
      setPhase('idle')
    })
  }

  const onIgnore = (row: PluginUpdateItem): void => {
    if (busyRef.current) return
    setIgnored(rememberIgnoredUpdate(ignored, row))
  }

  const onRestore = (row: PluginUpdateItem): void => {
    if (busyRef.current) return
    setIgnored(forgetIgnoredUpdate(ignored, row))
  }

  const onUpdateAll = (): void => {
    if (busyRef.current) return
    const queue = applicableUpdates(unignoredUpdates(rows, ignored))
    if (queue.length === 0) return
    busyRef.current = true
    setPhase('updating')
    setError(undefined)
    setFailures([])
    void updateAll(queue.map(row => row.id), row => {
      setCursor({ name: row.id, index: row.index, total: row.total })
    }).then(result => {
      const landed = new Set(result.applied.map(row => row.id))
      const restart = result.applied
        .filter(row => row.restartRequired === true)
        .map(row => ({ id: row.id, version: row.landed ?? '' }))
      setApplied(current => [...current, ...result.applied.map(row => row.id)])
      setRestartRequired(current => [...current, ...restart])
      setFailures(result.failed.map(row => ({ id: row.id, error: row.error ?? t('updateFailedUnknown') })))
      setRows(current => current.filter(item => !landed.has(item.id)))
    }).catch(reason => {
      setError(t('failed', { reason: messageOf(reason) }))
    }).finally(() => {
      setCursor(undefined)
      busyRef.current = false
      setPhase('idle')
    })
  }

  const onAskRestart = (): void => {
    if (busyRef.current) return
    busyRef.current = true
    setError(undefined)
    void restartPlan().then(answer => {
      setPlan(answer)
      setPanel('restart')
    }).catch(reason => {
      setError(t('failed', { reason: messageOf(reason) }))
      setPanel('list')
    }).finally(() => {
      busyRef.current = false
    })
  }

  const onRestart = (): void => {
    if (busyRef.current) return
    busyRef.current = true
    setError(undefined)
    void restart().then(mode => {
      setRestartMode(mode)
      setPlan(undefined)
      setPanel('none')
    }).catch(reason => {
      setError(t('failed', { reason: messageOf(reason) }))
    }).finally(() => {
      busyRef.current = false
    })
  }

  const shellProps = {
    'data-dsh-plugin': 'plugin-manager',
    'data-dsh-part': 'update-toolbar',
    'data-update-toolbar': true,
  } as const

  if (!isLoopback) {
    return (
      <div className={css.toolbar} {...shellProps} data-state="local-only">
        <button type="button" className={css.toolbarButton} disabled title={t('localOnlyBody')}>
          {t('checkUpdates')}
        </button>
      </div>
    )
  }

  const busy = phase !== 'idle'
  // Relaunch and systemd replace this process, so an accepted action stays in progress.
  const hostLeaves = restartMode === 'relaunch' || restartMode === 'systemd' || restartMode === 'desktop'
  const planMode = plan?.mode
  const errorLine = error === undefined
    ? null
    : <p className={css.error} role="alert" data-update-error>{error}</p>
  const remaining = visibleRows.length
  const failedCount = failures.length
  const summary = cursor !== undefined
    ? t('updatingAll', { name: cursor.name, index: String(cursor.index), total: String(cursor.total) })
    : remaining > 0
      ? t('updatesAvailable', { count: String(remaining) })
      : failedCount > 0
        ? t('updateAllPartial', { done: String(applied.length), failed: String(failedCount) })
        : applied.length > 0
          ? t('updateAllDone')
          : t('noUpdates')

  return (
    <div className={css.toolbar} {...shellProps} data-state={restartMode ?? phase} aria-busy={busy}>
      <button type="button" className={css.toolbarButton} data-update-check disabled={busy} onClick={onCheck}>
        {phase === 'checking' ? t('checking') : t('checkUpdates')}
      </button>

      {checked && (
        <button
          type="button"
          className={css.toolbarSummary}
          data-update-summary
          data-pending={pending.length}
          aria-expanded={panel === 'list'}
          onClick={() => { setPanel(panel === 'list' ? 'none' : 'list') }}
        >
          {summary}
        </button>
      )}

      <button
        type="button"
        className={applied.length > 0 ? `${css.toolbarButton} ${css.primary}` : css.toolbarButton}
        data-update-restart
        data-restart-pending={applied.length}
        disabled={busy || hostLeaves}
        onClick={() => { if (panel === 'restart') { setPanel('none'); setPlan(undefined); return } onAskRestart() }}
      >
        {hostLeaves ? t('restarting') : t('restartNow')}
      </button>

      {restartMode !== undefined && panel !== 'restart' && (
        <span className={css.toolbarHint} role="status" data-update-restart-hint={restartMode}>
          {restartMode === 'shell' ? t('restartDesktopHint') : restartMode === 'manual' ? t('restartManualHint') : restartMode === 'desktop' ? t('restartDesktopAppHint') : t('restartRelaunchHint')}
        </span>
      )}

      {panel === 'list' && (
        <div className={css.panel} data-update-panel role="group" aria-label={t('updatesPanelTitle')}>
          {errorLine}
          {applied.length > 0 && (
            <p className={css.ok} data-update-applied>
              {failedCount > 0
                ? t('updateAllPartial', { done: String(applied.length), failed: String(failedCount) })
                : t('updateAllDone')}
            </p>
          )}
          {restartRequired.length > 0 && (
            <ul className={css.restartRequired} data-update-restart-required>
              {restartRequired.map(item => (
                <li key={item.id} className={css.panelRow} data-update-restart-row={item.id}>
                  <span className={css.panelName}>{item.id}</span>
                  <span className={css.restartRequiredLine}>{t('updateRestartRequired', { version: item.version })}</span>
                </li>
              ))}
            </ul>
          )}
          {visibleRows.length === 0 && applied.length === 0 && error === undefined && <p className={css.hint}>{t('noUpdates')}</p>}
          {visibleRows.length > 0 && (
            <ul className={css.panelList}>
              {visibleRows.map(row => {
                const gate = dshGateOf(row)
                const failure = failures.find(item => item.id === row.id)
                return (
                  <li key={row.id} className={css.panelRow} data-update-row={row.id} data-compatible={gate === 'open' ? 'yes' : 'no'}>
                    <span className={css.panelName}>{row.id}</span>
                    <span className={css.panelVersion}>{row.current} → {row.latest}</span>
                    {gate === 'open' ? null : (
                      <span className={css.compatBlocked} data-update-row-compat-reason={gate}>
                        {row.requiresDsh !== undefined
                          ? t(gate === 'unverified' ? 'updateUnverifiedDsh' : 'updateBlockedDsh', {
                            min: displayMinimumVersion(row.requiresDsh),
                          })
                          : t('updateUnverifiedDshUnknownRange')}
                      </span>
                    )}
                    {failure === undefined ? null : (
                      <span className={css.compatBlocked} data-update-row-error={failure.id}>
                        {t('updateFailedRow', { reason: failure.error })}
                      </span>
                    )}
                    <button
                      type="button"
                      className={`${css.toolbarButton} ${css.rowAction}`}
                      data-update-ignore={row.id}
                      disabled={busy}
                      onClick={() => { onIgnore(row) }}
                    >
                      {t('ignoreUpdate')}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {ignoredRows.length > 0 && (
            <div data-ignored-updates>
              <p className={css.hint}>{t('ignoredUpdates', { count: String(ignoredRows.length) })}</p>
              <ul className={css.panelList}>
                {ignoredRows.map(row => (
                  <li key={row.id} className={css.panelRow} data-ignored-update-row={row.id}>
                    <span className={css.panelName}>{row.id}</span>
                    <span className={css.panelVersion}>{row.current} → {row.latest}</span>
                    <button
                      type="button"
                      className={`${css.toolbarButton} ${css.rowAction}`}
                      data-update-restore={row.id}
                      disabled={busy}
                      onClick={() => { onRestore(row) }}
                    >
                      {t('restoreUpdate')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className={css.panelActions}>
            <HelpHint content={t('thirdPartyOnly')} label={`? ${t('updatesPanelTitle')}`} />
            {pending.length > 0 && (
              <button type="button" className={`${css.button} ${css.primary}`} data-update-all disabled={busy} onClick={onUpdateAll}>
                {phase === 'updating' ? t('updating') : t('updateAll', { count: String(pending.length) })}
              </button>
            )}
            {applied.length > 0 && (
              <button type="button" className={`${css.button} ${css.primary}`} data-update-panel-restart disabled={busy} onClick={onAskRestart}>
                {t('restartNow')}
              </button>
            )}
          </div>
        </div>
      )}

      {panel === 'restart' && (
        <div className={css.panel} data-update-restart-panel data-restart-plan={planMode} role="group" aria-label={t('restartNow')}>
          {errorLine}
          <p className={css.hint} data-restart-plan-hint={planMode}>
            {planCopy(plan, t)}
          </p>
          {planMode === 'shell' && <p className={css.hint}>{t('restartShellWarning')}</p>}
          <div className={css.panelActions}>
            <button type="button" className={css.button} data-restart-cancel onClick={() => { setPanel('none'); setPlan(undefined) }}>
              {t('cancel')}
            </button>
            {planMode !== 'manual' && (
              <button
                type="button"
                className={`${css.button} ${css.primary}`}
                data-restart-confirm
                onClick={onRestart}
              >
                {t('restartConfirm')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
