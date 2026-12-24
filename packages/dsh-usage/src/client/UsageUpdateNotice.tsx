import { useEffect, useState, type ReactNode } from 'react'
import { isNewerRelease, isReleaseVersion, type UsageUpdateView } from '../core/update.ts'
import { t } from './locales.ts'
import styles from './usage.module.css'

export const USAGE_UPDATE_POLL_MS = 6 * 60 * 60 * 1000
const UPDATE_FETCH_TIMEOUT_MS = 10_000
const LATEST_RELEASE_URL = 'https://github.com/zhu1090093659/dsh-web/releases/latest'

function UpdateIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 12V3m-3 3 3-3 3 3M3.5 12.5v1h9v-1" />
    </svg>
  )
}

function parseUpdate(value: Partial<UsageUpdateView> | null): string | null | undefined {
  if (value === null || typeof value.current !== 'string' || !isReleaseVersion(value.current)) return undefined
  if (value.latest === null) return null
  if (typeof value.latest === 'string' && isNewerRelease(value.current, value.latest)) return value.latest
  return undefined
}

export function UsageUpdateNotice(): ReactNode {
  const [latest, setLatest] = useState<string | null>(null)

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
          if (!disposed) setLatest(next === undefined ? null : next)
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

  if (latest === null) return null
  const label = t('usage.foot.update', { version: latest })
  return (
    <a
      className={styles.footUpdate}
      href={LATEST_RELEASE_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={t('usage.foot.update.open', { version: latest })}
      title={t('usage.foot.update.open', { version: latest })}
    >
      <UpdateIcon />
      <span>{label}</span>
    </a>
  )
}
