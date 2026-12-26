import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { isNewerRelease, isReleaseVersion, type UsagePrefetchState, type UsageUpdateView } from '../core/update.ts'
import { t } from './locales.ts'
import { UsageUpdateDialog } from './UsageUpdateDialog.tsx'
import styles from './usage.module.css'

export const USAGE_UPDATE_POLL_MS = 60 * 60 * 1000
const UPDATE_FETCH_TIMEOUT_MS = 10_000

interface UpdateBannerInfo {
  current: string
  latest: string
  target: string
  prefetch?: UsagePrefetchState
  npmLatest?: string | null
  requiresDsh?: string
  hostVersion?: string
}

function UpdateIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 12V3m-3 3 3-3 3 3M3.5 12.5v1h9v-1" />
    </svg>
  )
}

function parseUpdate(value: Partial<UsageUpdateView> | null): UpdateBannerInfo | null {
  if (value === null || typeof value !== 'object' || typeof value.current !== 'string' || !isReleaseVersion(value.current)) return null
  if (typeof value.latest !== 'string' || !isReleaseVersion(value.latest) || !isNewerRelease(value.current, value.latest)) return null
  if (typeof value.target !== 'string' || value.target === '') return null
  return {
    current: value.current,
    latest: value.latest,
    target: value.target,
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
  const { locale, onReload } = props
  const [info, setInfo] = useState<UpdateBannerInfo | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [dialogInfo, setDialogInfo] = useState<UpdateBannerInfo | null>(null)
  const [, setLocaleTick] = useState(0)

  useEffect(() => locale?.subscribe(() => setLocaleTick(tick => tick + 1)), [locale])

  useEffect(() => {
    let disposed = false
    let refreshing = false
    let lastCheckedAt = 0
    let timer: number | undefined
    function clearRefresh(): void {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = undefined
    }
    function scheduleRefresh(delay = USAGE_UPDATE_POLL_MS): void {
      clearRefresh()
      if (!disposed && document.visibilityState === 'visible') {
        timer = window.setTimeout(() => { void refresh() }, delay)
      }
    }
    async function refresh(): Promise<void> {
      if (refreshing) return
      refreshing = true
      clearRefresh()
      lastCheckedAt = Date.now()
      try {
        const response = await fetch('api/dsh-usage/update', {
          cache: 'no-store',
          signal: AbortSignal.timeout(UPDATE_FETCH_TIMEOUT_MS),
        })
        if (response.ok) {
          const next = parseUpdate(await response.json() as Partial<UsageUpdateView> | null)
          if (!disposed) setInfo(next)
        }
      } catch {

      } finally {
        refreshing = false
        scheduleRefresh()
      }
    }
    function onVisibility(): void {
      if (document.visibilityState !== 'visible') {
        clearRefresh()
        return
      }
      const remaining = Math.max(0, USAGE_UPDATE_POLL_MS - (Date.now() - lastCheckedAt))
      if (remaining === 0) void refresh()
      else scheduleRefresh(remaining)
    }
    document.addEventListener('visibilitychange', onVisibility)
    void refresh()
    return () => {
      disposed = true
      clearRefresh()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  if (info === null) return null
  const label = t('usage.foot.update', { version: info.latest })
  return (
    <>
      <button
        type="button"
        className={styles.footUpdate}
        data-update-state="available"
        aria-haspopup="dialog"
        aria-label={t('usage.foot.update.open', { version: info.latest })}
        title={t('usage.foot.update.open', { version: info.latest })}
        onClick={() => {
          setDialogInfo(info)
          setDialogOpen(true)
        }}
      >
        <UpdateIcon />
        <span>{label}</span>
      </button>
      {dialogOpen && dialogInfo !== null && typeof document !== 'undefined' && createPortal(
        <UsageUpdateDialog
          current={dialogInfo.current}
          latest={dialogInfo.latest}
          target={dialogInfo.target}
          {...(dialogInfo.prefetch !== undefined ? { prefetch: dialogInfo.prefetch } : {})}
          {...(dialogInfo.npmLatest !== undefined ? { npmLatest: dialogInfo.npmLatest } : {})}
          {...(dialogInfo.requiresDsh !== undefined ? { requiresDsh: dialogInfo.requiresDsh } : {})}
          {...(dialogInfo.hostVersion !== undefined ? { hostVersion: dialogInfo.hostVersion } : {})}
          {...(locale !== undefined ? { locale } : {})}
          {...(onReload !== undefined ? { onReload } : {})}
          onClose={() => setDialogOpen(false)}
        />,
        document.body,
      )}
    </>
  )
}
