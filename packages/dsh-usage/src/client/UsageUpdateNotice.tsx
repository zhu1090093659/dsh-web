import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { isNewerRelease, isReleaseVersion, type UsageApplyJob, type UsagePrefetchState, type UsageUpdateView } from '../core/update.ts'
import { t } from './locales.ts'
import { UsageUpdateDialog, markJobReloadedOnce } from './UsageUpdateDialog.tsx'
import styles from './usage.module.css'

export const USAGE_UPDATE_POLL_MS = 5 * 60 * 1000
export const USAGE_UPDATE_RETRY_POLL_MS = 60 * 1000
export const USAGE_UPDATE_RECHECK_STALE_MS = 2 * 60 * 1000
export const USAGE_UPDATE_ACTIVE_POLL_MS = 2_000
const UPDATE_FETCH_TIMEOUT_MS = 10_000
const FAMILY_TARGET_PACKAGE = '@linxin666/dsh-web-all'

interface UpdateBannerInfo {
  current: string
  latest: string | null
  target: string
  prefetch?: UsagePrefetchState
  npmLatest?: string | null
  requiresDsh?: string
  hostVersion?: string
  job?: UsageApplyJob
}

interface NoticePoller {
  syncFast(): void
  refreshRunningNow(): void
}

function UpdateIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 12V3m-3 3 3-3 3 3M3.5 12.5v1h9v-1" />
    </svg>
  )
}

function parseJob(value: unknown): UsageApplyJob | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const raw = value as Partial<UsageApplyJob>
  if (typeof raw.id !== 'string' || raw.id === '') return undefined
  if (raw.phase !== 'running' && raw.phase !== 'done' && raw.phase !== 'error') return undefined
  if (typeof raw.target !== 'string' || raw.target === '' || typeof raw.targetVersion !== 'string' || !isReleaseVersion(raw.targetVersion)) return undefined
  return {
    id: raw.id,
    phase: raw.phase,
    target: raw.target,
    targetVersion: raw.targetVersion,
    ...(raw.restartRequired !== undefined ? { restartRequired: raw.restartRequired === true } : {}),
    ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
    ...(typeof raw.warning === 'string' && raw.warning !== '' ? { warning: raw.warning } : {}),
  }
}

function parseUpdate(value: Partial<UsageUpdateView> | null): UpdateBannerInfo | null {
  if (value === null || typeof value !== 'object' || typeof value.current !== 'string' || !isReleaseVersion(value.current)) return null
  const job = parseJob(value.job)
  const latest = typeof value.latest === 'string' && isReleaseVersion(value.latest) && isNewerRelease(value.current, value.latest) ? value.latest : null
  const target = typeof value.target === 'string' && value.target !== ''
    ? value.target
    : job !== undefined
      ? job.target
      : value.target === undefined && latest !== null
        ? FAMILY_TARGET_PACKAGE
        : null
  if (target === null) return null
  const pendingRestart = job !== undefined && job.phase === 'done' && job.restartRequired === true
  const runningJob = job !== undefined && job.phase === 'running'
  if (!runningJob && !pendingRestart && latest === null) return null
  return {
    current: value.current,
    latest,
    target,
    ...(job !== undefined ? { job } : {}),
    ...(value.prefetch !== undefined ? { prefetch: value.prefetch } : {}),
    ...(value.npmLatest !== undefined ? { npmLatest: value.npmLatest } : {}),
    ...(typeof value.requiresDsh === 'string' ? { requiresDsh: value.requiresDsh } : {}),
    ...(typeof value.hostVersion === 'string' ? { hostVersion: value.hostVersion } : {}),
  }
}

export interface UsageUpdateNoticeProps {
  locale?: { subscribe(listener: () => void): () => void }
  onReload?: () => void
}

export function UsageUpdateNotice(props: UsageUpdateNoticeProps = {}): ReactNode {
  const { locale } = props
  const [info, setInfo] = useState<UpdateBannerInfo | null>(null)
  const [trackedJob, setTrackedJob] = useState<UsageApplyJob | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [dialogInfo, setDialogInfo] = useState<UpdateBannerInfo | null>(null)
  const [, setLocaleTick] = useState(0)
  const onReloadRef = useRef(props.onReload)
  onReloadRef.current = props.onReload
  const trackedJobRef = useRef<UsageApplyJob | null>(null)
  const pollerRef = useRef<NoticePoller | null>(null)
  const wasDialogOpenRef = useRef(false)
  const dialogOpenRef = useRef(dialogOpen)
  dialogOpenRef.current = dialogOpen

  useEffect(() => locale?.subscribe(() => setLocaleTick(tick => tick + 1)), [locale])

  const maybeReloadForDoneJob = useCallback((job: UsageApplyJob | undefined): void => {
    if (job === undefined || job.phase !== 'done' || job.restartRequired === true || job.id === '') return
    if (!markJobReloadedOnce(job.id)) return
    if (onReloadRef.current !== undefined) onReloadRef.current()
    else window.location.reload()
  }, [])

  const applyJobToBanner = useCallback((job: UsageApplyJob): void => {
    setInfo(prev => {
      const base: UpdateBannerInfo = prev ?? { current: job.targetVersion, latest: null, target: job.target }
      if (job.phase === 'done' && job.restartRequired !== true) {
        const next = { ...base }
        delete next.job
        return next
      }
      return { ...base, job }
    })
  }, [])

  const clearBannerJob = useCallback((): void => {
    setInfo(prev => {
      if (prev === null) return prev
      const next = { ...prev }
      delete next.job
      return next
    })
  }, [])

  useEffect(() => {
    let disposed = false
    let refreshingView = false
    let refreshingJob = false
    let fast = false
    let lastCheckedAt: number | null = null
    let timer: number | undefined

    function clearRefresh(): void {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = undefined
    }

    function intervalMs(): number {
      return fast && !dialogOpenRef.current ? USAGE_UPDATE_ACTIVE_POLL_MS : USAGE_UPDATE_POLL_MS
    }

    function scheduleRefresh(delay = intervalMs()): void {
      clearRefresh()
      if (!disposed && document.visibilityState === 'visible') {
        timer = window.setTimeout(() => { void tick() }, delay)
      }
    }

    async function tick(): Promise<void> {
      if (fast) await refreshTrackedJob()
      else await refreshView()
    }

    async function refreshView(): Promise<void> {
      if (refreshingView) return
      refreshingView = true
      clearRefresh()
      lastCheckedAt = Date.now()
      let retrySoon = false
      try {
        const response = await fetch('api/dsh-usage/update', {
          cache: 'no-store',
          signal: AbortSignal.timeout(UPDATE_FETCH_TIMEOUT_MS),
        })
        if (!response.ok) {
          retrySoon = true
        } else {
          const body = await response.json() as Partial<UsageUpdateView> | null
          const rawJob = body !== null && typeof body === 'object' ? parseJob(body.job) : undefined
          const next = parseUpdate(body)
          if (!disposed) {
            if (rawJob !== undefined && rawJob.phase === 'done' && rawJob.restartRequired !== true) {
              applyJobToBanner(rawJob)
              maybeReloadForDoneJob(rawJob)
              trackedJobRef.current = null
              setTrackedJob(null)
            } else {
              setInfo(next)
              const nextRunning = next?.job !== undefined && next.job.phase === 'running' ? next.job : null
              trackedJobRef.current = nextRunning
              setTrackedJob(nextRunning)
            }
          }
        }
      } catch {
        retrySoon = true
      } finally {
        refreshingView = false
        if (!disposed) scheduleRefresh(retrySoon ? USAGE_UPDATE_RETRY_POLL_MS : intervalMs())
      }
    }

    async function refreshTrackedJob(): Promise<void> {
      const active = trackedJobRef.current
      if (active === null || active.phase !== 'running') {
        fast = false
        await refreshView()
        return
      }
      if (refreshingJob) return
      refreshingJob = true
      clearRefresh()
      lastCheckedAt = Date.now()
      try {
        const response = await fetch(`api/dsh-usage/update/apply?id=${encodeURIComponent(active.id)}`, {
          cache: 'no-store',
          signal: AbortSignal.timeout(UPDATE_FETCH_TIMEOUT_MS),
        })
        if (response.ok && !disposed) {
          const body = await response.json() as { job?: unknown } | null
          const job = body !== null && typeof body === 'object' ? parseJob(body.job) : undefined
          if (job !== undefined && job.id === active.id) {
            applyJobToBanner(job)
            if (job.phase === 'running') {
              trackedJobRef.current = job
              setTrackedJob(job)
            } else {
              trackedJobRef.current = null
              setTrackedJob(null)
              if (job.phase === 'done' && job.restartRequired !== true) maybeReloadForDoneJob(job)
            }
          }
        }
      } catch {
      } finally {
        refreshingJob = false
        if (!disposed) {
          fast = trackedJobRef.current !== null && trackedJobRef.current.phase === 'running'
          scheduleRefresh()
        }
      }
    }

    function syncFast(): void {
      if (disposed) return
      fast = trackedJobRef.current !== null && trackedJobRef.current.phase === 'running'
      scheduleRefresh()
    }

    pollerRef.current = {
      syncFast,
      refreshRunningNow() {
        const active = trackedJobRef.current
        if (!disposed && active !== null && active.phase === 'running') {
          fast = true
          void refreshTrackedJob()
        }
      },
    }

    function onActiveSignal(): void {
      if (disposed || document.visibilityState !== 'visible' || refreshingView) return
      const elapsed = lastCheckedAt === null ? null : Date.now() - lastCheckedAt
      if (elapsed === null || elapsed >= USAGE_UPDATE_RECHECK_STALE_MS) {
        void tick()
        return
      }
      scheduleRefresh(Math.max(0, intervalMs() - elapsed))
    }

    function onVisibility(): void {
      if (document.visibilityState !== 'visible') {
        clearRefresh()
        return
      }
      onActiveSignal()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', onActiveSignal)
    window.addEventListener('online', onActiveSignal)
    void refreshView()
    return () => {
      disposed = true
      pollerRef.current = null
      clearRefresh()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('focus', onActiveSignal)
      window.removeEventListener('online', onActiveSignal)
    }
  }, [applyJobToBanner, maybeReloadForDoneJob])

  useEffect(() => {
    pollerRef.current?.syncFast()
  }, [trackedJob, dialogOpen])

  useEffect(() => {
    if (wasDialogOpenRef.current && !dialogOpen) pollerRef.current?.refreshRunningNow()
    wasDialogOpenRef.current = dialogOpen
  }, [dialogOpen])

  const handleDialogJobChange = useCallback((nextJob: UsageApplyJob | null): void => {
    if (nextJob === null) return
    if (nextJob.phase === 'running') {
      if (nextJob.id === '') return
      trackedJobRef.current = nextJob
      setTrackedJob(nextJob)
      applyJobToBanner(nextJob)
      return
    }
    trackedJobRef.current = null
    setTrackedJob(null)
    if (nextJob.phase === 'done') {
      applyJobToBanner(nextJob)
      maybeReloadForDoneJob(nextJob)
    } else {
      clearBannerJob()
    }
  }, [applyJobToBanner, clearBannerJob, maybeReloadForDoneJob])

  if (info === null) return null
  let bannerState: string
  let label: string
  let ariaLabel: string
  const pending = info.job
  if (pending !== undefined && pending.phase === 'done' && pending.restartRequired === true) {
    bannerState = 'restart-ready'
    label = t('usage.foot.update.ready', { version: pending.targetVersion })
    ariaLabel = label
  } else if (pending !== undefined && pending.phase === 'running') {
    bannerState = 'running'
    label = t('usage.foot.update.running', { version: pending.targetVersion })
    ariaLabel = label
  } else if (info.latest !== null) {
    bannerState = 'available'
    label = t('usage.foot.update', { version: info.latest })
    ariaLabel = t('usage.foot.update.open', { version: info.latest })
  } else {
    return null
  }

  const dialogLatest = dialogInfo !== null ? (dialogInfo.latest ?? dialogInfo.job?.targetVersion ?? dialogInfo.current) : null
  return (
    <>
      <button
        type="button"
        className={styles.footUpdate}
        data-update-state={bannerState}
        aria-haspopup="dialog"
        aria-label={ariaLabel}
        title={ariaLabel}
        onClick={() => {
          setDialogInfo(info)
          setDialogOpen(true)
        }}
      >
        <UpdateIcon />
        <span>{label}</span>
      </button>
      {dialogOpen && dialogInfo !== null && dialogLatest !== null && typeof document !== 'undefined' && createPortal(
        <UsageUpdateDialog
          current={dialogInfo.current}
          latest={dialogLatest}
          target={dialogInfo.target}
          {...(dialogInfo.prefetch !== undefined ? { prefetch: dialogInfo.prefetch } : {})}
          {...(dialogInfo.npmLatest !== undefined ? { npmLatest: dialogInfo.npmLatest } : {})}
          {...(dialogInfo.requiresDsh !== undefined ? { requiresDsh: dialogInfo.requiresDsh } : {})}
          {...(dialogInfo.hostVersion !== undefined ? { hostVersion: dialogInfo.hostVersion } : {})}
          {...(dialogInfo.job !== undefined ? { initialJob: dialogInfo.job } : {})}
          {...(locale !== undefined ? { locale } : {})}
          {...(props.onReload !== undefined ? { onReload: props.onReload } : {})}
          onJobChange={handleDialogJobChange}
          onClose={() => setDialogOpen(false)}
        />,
        document.body,
      )}
    </>
  )
}
