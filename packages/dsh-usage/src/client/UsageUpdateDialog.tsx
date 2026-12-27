import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { isNewerRelease, isReleaseVersion, type UsageApplyJob, type UsagePrefetchState } from '../core/update.ts'
import { UPDATE_NOTE_GROUP_KEYS, type UsageUpdateNoteGroups, type UsageUpdateNoteNotice, type UpdateNoteGroupKey } from '../core/update-notes.ts'
import { dictionary, t, zh } from './locales.ts'
import styles from './usage.module.css'

export const USAGE_UPDATE_PREFETCH_POLL_MS = 3_000
export const USAGE_UPDATE_APPLY_POLL_MS = 1_000
export const USAGE_UPDATE_RESTART_POLL_MS = 1_500
export const USAGE_UPDATE_APPLY_TIMEOUT_MS = 8 * 60 * 1_000
export const USAGE_UPDATE_RELOADED_JOB_KEY = 'dsh-usage.update.reloadedJob'
export const USAGE_UPDATE_POLL_NOT_FOUND_LIMIT = 15
const NOTES_FETCH_TIMEOUT_MS = 30_000
const APPLY_POST_TIMEOUT_MS = 60_000
const RESTART_CONFIRM_TIMEOUT_MS = 3 * 60_000

let fallbackReloadedJobId: string | null = null

export function markJobReloadedOnce(jobId: string): boolean {
  if (jobId === '' || typeof window === 'undefined') return false
  try {
    if (window.sessionStorage.getItem(USAGE_UPDATE_RELOADED_JOB_KEY) === jobId) return false
    window.sessionStorage.setItem(USAGE_UPDATE_RELOADED_JOB_KEY, jobId)
    return true
  } catch {
    if (fallbackReloadedJobId === jobId) return false
    fallbackReloadedJobId = jobId
    return true
  }
}

type NotesState =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | { status: 'ready'; groups: UsageUpdateNoteGroups; notices: UsageUpdateNoteNotice[]; missing: string[]; truncated: boolean }

interface LiveUpdateInfo {
  target: string | null
  prefetch: UsagePrefetchState
  npmLatest?: string | null
  requiresDsh?: string
  hostVersion?: string
}

interface RestartPlanWire {
  mode: 'relaunch' | 'systemd' | 'shell' | 'manual'
  unit?: string
}

type RestartViewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'manual-fallback' }
  | { status: 'plan'; plan: RestartPlanWire; error?: string }
  | { status: 'restarting'; plan?: RestartPlanWire; error?: string }

export interface UsageUpdateDialogProps {
  current: string
  latest: string
  target: string | null
  prefetch?: UsagePrefetchState
  npmLatest?: string | null
  requiresDsh?: string
  hostVersion?: string
  locale?: { subscribe(listener: () => void): () => void }
  hostname?: string
  onClose: () => void
  onReload?: () => void
  initialJob?: UsageApplyJob | null
  onJobChange?: (job: UsageApplyJob | null) => void
}

export function isBrowserLoopbackHost(hostname: string = typeof window !== 'undefined' ? window.location.hostname : ''): boolean {
  const normalized = hostname.toLowerCase()
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '[::1]' || normalized === '::1'
}

function parsePrefetchState(value: unknown): UsagePrefetchState {
  return value === 'downloading' || value === 'ready' || value === 'failed' || value === 'idle' ? value : 'idle'
}

function parseNotesPayload(value: unknown): Extract<NotesState, { status: 'ready' }> | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const body = value as { ok?: unknown; groups?: unknown; notices?: unknown; missing?: unknown; truncated?: unknown }
  if (body.ok === false || body.groups === null || typeof body.groups !== 'object') return undefined
  const rawGroups = body.groups as Record<string, unknown>
  const groups: UsageUpdateNoteGroups = { feat: [], improve: [], fix: [], other: [] }
  for (const key of UPDATE_NOTE_GROUP_KEYS) {
    const list = rawGroups[key]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (item === null || typeof item !== 'object') continue
      const entry = item as { version?: unknown; zh?: unknown; en?: unknown }
      if (typeof entry.version !== 'string' || typeof entry.zh !== 'string' || typeof entry.en !== 'string') continue
      groups[key].push({ version: entry.version, zh: entry.zh, en: entry.en })
    }
  }
  const notices: UsageUpdateNoteNotice[] = []
  if (Array.isArray(body.notices)) {
    for (const item of body.notices) {
      if (item === null || typeof item !== 'object') continue
      const notice = item as { version?: unknown; text?: unknown }
      if (typeof notice.version === 'string' && typeof notice.text === 'string' && notice.text !== '') {
        notices.push({ version: notice.version, text: notice.text })
      }
    }
  }
  const missing = Array.isArray(body.missing) ? body.missing.filter((v): v is string => typeof v === 'string') : []
  return { status: 'ready', groups, notices, missing, truncated: body.truncated === true }
}

function parseRestartPlan(value: unknown): RestartPlanWire | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const restart = (value as { restart?: unknown }).restart
  if (restart === null || typeof restart !== 'object') return undefined
  const mode = (restart as { mode?: unknown }).mode
  if (mode !== 'relaunch' && mode !== 'systemd' && mode !== 'shell' && mode !== 'manual') return undefined
  const unit = (restart as { unit?: unknown }).unit
  return typeof unit === 'string' ? { mode, unit } : { mode }
}

function groupLabelKey(key: UpdateNoteGroupKey): string {
  return `usage.update.group.${key}`
}

export function UsageUpdateDialog(props: UsageUpdateDialogProps): ReactNode {
  const { current, latest, locale, onClose } = props
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onReloadRef = useRef(props.onReload)
  onReloadRef.current = props.onReload
  const onJobChangeRef = useRef(props.onJobChange)
  onJobChangeRef.current = props.onJobChange
  const reloadOnceRef = useRef(false)
  const applyLockRef = useRef(false)
  const restartLockRef = useRef(false)
  const doneHandledRef = useRef<string | null>(null)
  const planRequestedForRef = useRef<string | null>(null)

  const [, setLocaleTick] = useState(0)
  const [notes, setNotes] = useState<NotesState>({ status: 'loading' })
  const [notesRetry, setNotesRetry] = useState(0)
  const [live, setLive] = useState<LiveUpdateInfo>({
    target: props.target,
    prefetch: props.prefetch ?? 'idle',
    ...(props.npmLatest !== undefined ? { npmLatest: props.npmLatest } : {}),
    ...(props.requiresDsh !== undefined ? { requiresDsh: props.requiresDsh } : {}),
    ...(props.hostVersion !== undefined ? { hostVersion: props.hostVersion } : {}),
  })
  const [job, setJob] = useState<UsageApplyJob | null>(props.initialJob ?? null)
  const [restartView, setRestartView] = useState<RestartViewState>({ status: 'idle' })

  useEffect(() => {
    onJobChangeRef.current?.(job)
  }, [job])

  useEffect(() => locale?.subscribe(() => setLocaleTick(tick => tick + 1)), [locale])

  useEffect(() => {
    dialogRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onCloseRef.current()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), NOTES_FETCH_TIMEOUT_MS)
    setNotes({ status: 'loading' })
    void (async () => {
      try {
        const response = await fetch('api/dsh-usage/update/notes', { cache: 'no-store', signal: controller.signal })
        const body: unknown = await response.json().catch(() => undefined)
        if (!active) return
        if (!response.ok) {
          const message = body !== null && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
            ? (body as { error: string }).error
            : `HTTP ${String(response.status)}`
          setNotes({ status: 'error', error: message })
          return
        }
        const parsed = parseNotesPayload(body)
        if (parsed === undefined) {
          setNotes({ status: 'error', error: 'invalid release notes payload' })
          return
        }
        setNotes(parsed)
      } catch (error) {
        if (active) setNotes({ status: 'error', error: error instanceof Error ? error.message : String(error) })
      } finally {
        window.clearTimeout(timeout)
      }
    })()
    return () => {
      active = false
      window.clearTimeout(timeout)
      controller.abort()
    }
  }, [notesRetry])

  useEffect(() => {
    let disposed = false
    let inFlight = false
    const timer = window.setInterval(() => {
      if (inFlight) return
      inFlight = true
      void (async () => {
        try {
          const response = await fetch('api/dsh-usage/update', { cache: 'no-store' })
          if (!response.ok) return
          const body = await response.json() as Record<string, unknown>
          if (disposed || body === null || typeof body !== 'object') return
          setLive(prev => ({
            target: typeof body.target === 'string' ? body.target : body.target === null ? null : prev.target,
            prefetch: typeof body.prefetch === 'string' ? parsePrefetchState(body.prefetch) : prev.prefetch,
            ...(typeof body.npmLatest === 'string' || body.npmLatest === null ? { npmLatest: body.npmLatest } : {}),
            ...(typeof body.requiresDsh === 'string' ? { requiresDsh: body.requiresDsh } : {}),
            ...(typeof body.hostVersion === 'string' ? { hostVersion: body.hostVersion } : {}),
          }))
        } catch {
        } finally {
          inFlight = false
        }
      })()
    }, USAGE_UPDATE_PREFETCH_POLL_MS)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const response = await fetch('api/dsh-usage/update/apply', { cache: 'no-store' })
        if (!response.ok) return
        const body = await response.json() as { job?: UsageApplyJob | null }
        if (!active || body === null || body.job === undefined || body.job === null) return
        const candidate = body.job
        if (candidate.id === '') return
        const resumable = candidate.phase === 'running'
          || (candidate.phase === 'done' && candidate.restartRequired === true)
        if (!resumable) return
        setJob(prev => prev !== null ? prev : candidate)
      } catch {
      }
    })()
    return () => {
      active = false
    }
  }, [latest])

  const runningJobId = job !== null && job.phase === 'running' && job.id !== '' ? job.id : null
  useEffect(() => {
    if (runningJobId === null) return
    let stopped = false
    let inFlight = false
    const timer = window.setInterval(() => {
      if (stopped || inFlight) return
      inFlight = true
      void (async () => {
        try {
          const response = await fetch(`api/dsh-usage/update/apply?id=${encodeURIComponent(runningJobId)}`, { cache: 'no-store' })
          if (!response.ok) return
          const body = await response.json() as { job?: UsageApplyJob | null }
          if (stopped || body === null || body.job === undefined || body.job === null) return
          if (body.job.id !== runningJobId) return
          setJob(prev => prev !== null && prev.phase === 'done' ? prev : body.job!)
        } catch {
        } finally {
          inFlight = false
        }
      })()
    }, USAGE_UPDATE_APPLY_POLL_MS)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [runningJobId])

  const isRestartDone = job !== null && job.phase === 'done' && job.restartRequired === true

  useEffect(() => {
    if (job === null || job.phase !== 'done') return
    if (doneHandledRef.current === job.id) return
    doneHandledRef.current = job.id
    if (job.restartRequired !== true && markJobReloadedOnce(job.id)) {
      reloadOnceRef.current = true
      if (onReloadRef.current !== undefined) onReloadRef.current()
      else window.location.reload()
    }
  }, [job])

  useEffect(() => {
    if (!isRestartDone || job === null) return
    if (planRequestedForRef.current === job.id) return
    planRequestedForRef.current = job.id
    let active = true
    setRestartView({ status: 'loading' })
    void (async () => {
      try {
        const response = await fetch('api/plugin-manager/restart', { cache: 'no-store' })
        if (!active) return
        if (response.status === 200) {
          const body: unknown = await response.json().catch(() => undefined)
          const plan = parseRestartPlan(body)
          if (plan !== undefined) {
            setRestartView({ status: 'plan', plan })
            return
          }
        }
        setRestartView({ status: 'manual-fallback' })
      } catch {
        if (active) setRestartView({ status: 'manual-fallback' })
      }
    })()
    return () => {
      active = false
    }
  }, [isRestartDone, job])

  const isRestarting = restartView.status === 'restarting'
  const activeTargetVersion = job?.targetVersion
  useEffect(() => {
    if (!isRestarting) return
    let stopped = false
    let inFlight = false
    const deadline = Date.now() + RESTART_CONFIRM_TIMEOUT_MS
    const timer = window.setInterval(() => {
      if (stopped || inFlight) return
      if (Date.now() >= deadline) {
        stopped = true
        window.clearInterval(timer)
        restartLockRef.current = false
        setRestartView(prev => prev.status === 'restarting'
          ? { status: 'plan', plan: prev.plan ?? { mode: 'manual' }, error: t('usage.update.restartError', { error: t('usage.update.applyTimeout') }) }
          : prev)
        return
      }
      inFlight = true
      void (async () => {
        try {
          const response = await fetch('api/dsh-usage/update', { cache: 'no-store' })
          if (stopped || !response.ok) return
          const body: unknown = await response.json().catch(() => undefined)
          if (stopped) return
          const runningCurrent = body !== null && typeof body === 'object' && typeof (body as { current?: unknown }).current === 'string' ? (body as { current: string }).current : undefined
          if (activeTargetVersion !== undefined && runningCurrent === activeTargetVersion) {
            stopped = true
            window.clearInterval(timer)
            if (!reloadOnceRef.current) {
              reloadOnceRef.current = true
              if (onReloadRef.current !== undefined) onReloadRef.current()
              else window.location.reload()
            }
          }
        } catch {
        } finally {
          inFlight = false
        }
      })()
    }, USAGE_UPDATE_RESTART_POLL_MS)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [isRestarting, activeTargetVersion])

  const startApply = async (): Promise<void> => {
    if (applyLockRef.current || (job !== null && job.phase === 'running')) return
    applyLockRef.current = true
    doneHandledRef.current = null
    const applyTarget = live.target ?? props.target ?? ''
    const applyVersion = job?.targetVersion ?? latest
    setJob({ id: '', phase: 'running', target: applyTarget, targetVersion: applyVersion })
    try {
      const response = await fetch('api/dsh-usage/update/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        cache: 'no-store',
        signal: AbortSignal.timeout(APPLY_POST_TIMEOUT_MS),
      })
      const body = await response.json().catch(() => ({})) as { job?: UsageApplyJob; error?: string }
      if (response.ok && body.job !== undefined && typeof body.job.id === 'string') {
        setJob(body.job)
      } else {
        setJob({ id: '', phase: 'error', target: applyTarget, targetVersion: applyVersion, error: body.error ?? `HTTP ${String(response.status)}` })
      }
    } catch (error) {
      setJob({ id: '', phase: 'error', target: applyTarget, targetVersion: applyVersion, error: error instanceof Error ? error.message : String(error) })
    } finally {
      applyLockRef.current = false
    }
  }

  const confirmRestart = async (): Promise<void> => {
    if (restartLockRef.current || restartView.status !== 'plan' || restartView.plan.mode === 'manual') return
    restartLockRef.current = true
    const plan = restartView.plan
    setRestartView({ status: 'loading' })
    try {
      const response = await fetch('api/plugin-manager/restart', { method: 'POST', cache: 'no-store' })
      const body: unknown = await response.json().catch(() => undefined)
      if (!response.ok) {
        const detail = body !== null && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
          ? (body as { error: string }).error
          : `HTTP ${String(response.status)}`
        restartLockRef.current = false
        setRestartView({ status: 'plan', plan, error: t('usage.update.restartError', { error: detail }) })
        return
      }
      const returnedPlan = parseRestartPlan(body)
      if ((returnedPlan?.mode ?? plan.mode) === 'manual') {
        restartLockRef.current = false
        setRestartView({ status: 'plan', plan: { mode: 'manual' } })
        return
      }
      setRestartView({ status: 'restarting', plan: returnedPlan ?? plan })
    } catch (error) {
      restartLockRef.current = false
      setRestartView({ status: 'plan', plan, error: t('usage.update.restartError', { error: error instanceof Error ? error.message : String(error) }) })
    }
  }

  const isZh = dictionary() === zh
  const npmMismatch = typeof live.npmLatest === 'string' && isReleaseVersion(live.npmLatest) && isNewerRelease(latest, live.npmLatest)
  const prefetchText = live.prefetch === 'downloading'
    ? t('usage.update.prefetch.downloading')
    : live.prefetch === 'ready'
      ? t('usage.update.prefetch.ready')
      : live.prefetch === 'failed'
        ? t('usage.update.prefetch.failed')
        : null
  const loopbackBrowser = isBrowserLoopbackHost(props.hostname ?? (typeof window !== 'undefined' ? window.location.hostname : ''))
  const canApply = live.target !== null && loopbackBrowser

  const renderRestartBody = (): ReactNode => {
    if (restartView.status === 'loading' || restartView.status === 'idle') {
      return <p className={styles.updateMeta} data-update-state="restart-loading">{t('usage.update.restartPlanLoading')}</p>
    }
    if (restartView.status === 'manual-fallback') {
      return <p className={styles.updateRestartText} data-update-state="restart-manual-fallback">{t('usage.update.restartManualFallback')}</p>
    }
    if (restartView.status === 'restarting') {
      return <p className={styles.updateRestartText} data-update-state="restarting">{t('usage.update.restarting')}</p>
    }
    const { plan } = restartView
    const text = plan.mode === 'systemd'
      ? t('usage.update.restartPlanSystemd', { unit: plan.unit ?? '' })
      : plan.mode === 'relaunch'
        ? t('usage.update.restartPlanRelaunch')
        : plan.mode === 'shell'
          ? t('usage.update.restartPlanShell')
          : t('usage.update.restartPlanManual')
    return (
      <>
        <p className={styles.updateRestartText} data-restart-mode={plan.mode}>{text}</p>
        {restartView.error !== undefined && <div role="alert" className={styles.updateError}>{restartView.error}</div>}
      </>
    )
  }

  const renderRestartFooter = (): ReactNode => {
    if (restartView.status === 'plan' && restartView.plan.mode !== 'manual') {
      return (
        <>
          <button type="button" className={styles.updateSecondaryButton} data-update-action="close" onClick={onClose}>
            {t('usage.update.close')}
          </button>
          <button type="button" className={styles.updatePrimaryButton} data-update-action="restart" onClick={() => { void confirmRestart() }}>
            {t('usage.update.restartConfirm')}
          </button>
        </>
      )
    }
    if (restartView.status === 'restarting') {
      return (
        <>
          <button type="button" className={styles.updateSecondaryButton} data-update-action="close" onClick={onClose}>
            {t('usage.update.close')}
          </button>
          <button type="button" className={styles.updatePrimaryButton} data-update-action="restart" disabled>
            {t('usage.update.restarting')}
          </button>
        </>
      )
    }
    return (
      <button type="button" className={styles.updatePrimaryButton} data-update-action="close" onClick={onClose}>
        {t('usage.update.close')}
      </button>
    )
  }

  const renderNotes = (): ReactNode => {
    if (notes.status === 'loading') {
      return <p className={styles.updateMeta} data-update-notes="loading">{t('usage.update.notesLoading')}</p>
    }
    if (notes.status === 'error') {
      return (
        <div className={styles.updateNotesErrorBlock}>
          <div role="alert" className={styles.updateError}>{t('usage.error', { error: notes.error })}</div>
          <button type="button" className={styles.updateSecondaryButton} data-update-action="notes-retry" onClick={() => setNotesRetry(value => value + 1)}>
            {t('usage.retry')}
          </button>
        </div>
      )
    }
    const hasItems = UPDATE_NOTE_GROUP_KEYS.some(key => notes.groups[key].length > 0)
    return (
      <>
        {notes.notices.length > 0 && (
          <details className={styles.updateNotices}>
            <summary className={styles.updateNoticesSummary}>{t('usage.update.noticesTitle')}</summary>
            <div className={styles.updateNoticesBody}>
              {notes.notices.map((notice, index) => (
                <div className={styles.updateNoticeItem} key={`${notice.version}-${index}`}>
                  <span className={styles.updateVersionTag}>{`v${notice.version}`}</span>
                  <p className={styles.updateNoticeText}>{notice.text}</p>
                </div>
              ))}
            </div>
          </details>
        )}
        {!hasItems && notes.notices.length === 0 && notes.missing.length === 0 && (
          <p className={styles.updateMeta}>{t('usage.update.notesEmpty')}</p>
        )}
        {UPDATE_NOTE_GROUP_KEYS.map(key => {
          const items = notes.groups[key]
          if (items.length === 0) return null
          return (
            <section className={styles.updateGroup} data-update-group={key} key={key}>
              <h3 className={styles.updateGroupTitle}>{t(groupLabelKey(key))}</h3>
              <ul className={styles.updateList}>
                {items.map((item, index) => (
                  <li className={styles.updateItem} key={`${item.version}-${index}`}>
                    <span className={styles.updateVersionTag}>{`v${item.version}`}</span>
                    <span className={styles.updateItemText}>{isZh ? item.zh : item.en}</span>
                  </li>
                ))}
              </ul>
            </section>
          )
        })}
        {notes.missing.length > 0 && (
          <p className={styles.updateMeta} data-update-missing="true">{t('usage.update.missing', { versions: notes.missing.map(v => `v${v}`).join(', ') })}</p>
        )}
        {notes.truncated && (
          <p className={styles.updateMeta} data-update-truncated="true">{t('usage.update.truncated')}</p>
        )}
      </>
    )
  }

  return (
    <div
      className={styles.updateOverlay}
      data-update-overlay="true"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={styles.updateDialog}
        data-update-dialog="true"
        tabIndex={-1}
      >
        <div className={styles.updateDialogHeader}>
          <h2 id={titleId} className={styles.updateDialogTitle}>{t('usage.update.title', { current, latest: job?.targetVersion ?? latest })}</h2>
          <button type="button" className={styles.updateCloseButton} aria-label={t('usage.update.closeDialog')} onClick={onClose}>
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
              <path d="m4 4 8 8m0-8-8 8" />
            </svg>
          </button>
        </div>
        <div className={styles.updateDialogBody}>
          {isRestartDone
            ? renderRestartBody()
            : (
              <>
                {npmMismatch && (
                  <p className={styles.updateCompatHint} data-update-npm-latest={live.npmLatest ?? undefined}>
                    {live.requiresDsh !== undefined && live.hostVersion !== undefined
                      ? t('usage.update.npmLatestMismatch', { npmLatest: live.npmLatest, requiresDsh: live.requiresDsh, hostVersion: live.hostVersion, latest })
                      : t('usage.update.npmLatestMismatchShort', { npmLatest: live.npmLatest, latest })}
                  </p>
                )}
                {renderNotes()}
              </>
            )}
        </div>
        <div className={styles.updateDialogFooter} data-update-footer="true">
          {!isRestartDone && (prefetchText !== null || job?.phase === 'running' || job?.phase === 'error') && (
            <div className={styles.updateFooterStatus} data-update-footer-status="true">
              {prefetchText !== null && (
                <p className={styles.updatePrefetch} data-prefetch-state={live.prefetch}>{prefetchText}</p>
              )}
              {job?.phase === 'running' && (
                <p className={styles.updateMeta} role="status">{t('usage.update.applying')}</p>
              )}
              {job?.phase === 'error' && (
                <div role="alert" className={styles.updateError} data-update-error="apply">{job.error ?? ''}</div>
              )}
            </div>
          )}
          {job?.warning !== undefined && job.warning !== '' && (
            <p className={styles.updateMeta} role="status" data-update-warning="true">{job.warning}</p>
          )}
          <div className={styles.updateFooterActions}>
          {isRestartDone
            ? renderRestartFooter()
            : !canApply
              ? (
                <>
                  <p className={styles.updateBlockedReason} data-update-blocked={live.target === null ? 'target' : 'remote'}>
                    {t(live.target === null ? 'usage.update.applyUnavailableTarget' : 'usage.update.applyLoopbackOnly')}
                  </p>
                  <button type="button" className={styles.updateSecondaryButton} data-update-action="close" onClick={onClose}>
                    {t('usage.update.close')}
                  </button>
                </>
              )
              : (
                <>
                  <button type="button" className={styles.updateSecondaryButton} data-update-action="close" onClick={onClose}>
                    {t('usage.update.close')}
                  </button>
                  {job?.phase === 'error'
                    ? (
                      <button type="button" className={styles.updatePrimaryButton} data-update-action="apply" onClick={() => { void startApply() }}>
                        {t('usage.retry')}
                      </button>
                    )
                    : job?.phase === 'running'
                      ? (
                        <button type="button" className={styles.updatePrimaryButton} data-update-action="apply" disabled>
                          {t('usage.update.applying')}
                        </button>
                      )
                      : (
                        <button type="button" className={styles.updatePrimaryButton} data-update-action="apply" onClick={() => { void startApply() }}>
                          {t('usage.update.apply')}
                        </button>
                      )}
                </>
              )}
          </div>
        </div>
      </div>
    </div>
  )
}
