import { useEffect, useState, type ReactNode } from 'react'
import { t } from './locales.ts'
import styles from './usage.module.css'
import { PARTNER_LOGO_DATA_URL } from './partner-logo.generated.ts'
import type { UsagePartnerVisibility } from '../core/partner.ts'

const PARTNER_LINK_PROPS = {
  href: 'https://modelgo.ai/?utm_source=dsh-web&utm_medium=sponsorship&utm_content=app&campaign_id=dsh-web&ad_group_id=app',
  target: '_blank',
  rel: 'noopener noreferrer sponsored',
} as const

const PARTNER_REFRESH_MS = 60_000
const PARTNER_FETCH_TIMEOUT_MS = 20_000
const MAX_TIMER_DELAY_MS = 2_147_483_647

async function loadPartnerVisibility(): Promise<UsagePartnerVisibility> {
  const response = await fetch('api/dsh-usage/partner', {
    cache: 'no-store',
    signal: AbortSignal.timeout(PARTNER_FETCH_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error('partner visibility failed')
  const value = await response.json() as Partial<UsagePartnerVisibility>
  if (typeof value.show !== 'boolean' || typeof value.remainingMs !== 'number' || !Number.isFinite(value.remainingMs)) {
    throw new Error('invalid partner visibility')
  }
  if (value.remainingMs < 0 || (value.show ? value.remainingMs <= 0 : value.remainingMs !== 0)) {
    throw new Error('invalid partner visibility')
  }
  return { show: value.show, remainingMs: value.remainingMs }
}

export function PartnerBanner(): ReactNode {
  const [allowed, setAllowed] = useState(false)

  useEffect(() => {
    let disposed = false
    let generation = 0
    let refreshTimer: number | undefined
    let expiryTimer: number | undefined

    function clearRefresh(): void {
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      refreshTimer = undefined
    }

    function clearExpiry(): void {
      if (expiryTimer !== undefined) window.clearTimeout(expiryTimer)
      expiryTimer = undefined
    }

    function hide(): void {
      if (!disposed) setAllowed(false)
    }

    function scheduleRefresh(): void {
      clearRefresh()
      if (!disposed && document.visibilityState === 'visible') {
        refreshTimer = window.setTimeout(() => { void refresh() }, PARTNER_REFRESH_MS)
      }
    }

    async function refresh(): Promise<void> {
      const current = ++generation
      clearRefresh()
      try {
        const next = await loadPartnerVisibility()
        if (disposed || current !== generation) return
        setAllowed(next.show)
        clearExpiry()
        if (next.show) {
          if (next.remainingMs <= MAX_TIMER_DELAY_MS) {
            expiryTimer = window.setTimeout(hide, next.remainingMs)
          }
        }
      } catch {
        if (disposed || current !== generation) return
        hide()
        clearExpiry()
      }
      scheduleRefresh()
    }

    function onVisibility(): void {
      generation += 1
      clearRefresh()
      clearExpiry()
      hide()
      if (document.visibilityState === 'visible') void refresh()
    }

    document.addEventListener('visibilitychange', onVisibility)
    if (document.visibilityState === 'visible') void refresh()
    return () => {
      disposed = true
      generation += 1
      clearRefresh()
      clearExpiry()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  if (!allowed) return null
  const tag = t('usage.partner.tag')
  return (
    <aside className={styles.partnerBanner} aria-label={tag}>
      <span className={styles.partnerBrand}>
        <span className={styles.partnerTag}>{tag}</span>
        <a {...PARTNER_LINK_PROPS} className={styles.partnerLogoLink} aria-label="ModelGo">
          <img className={styles.partnerLogo} src={PARTNER_LOGO_DATA_URL} alt="ModelGo" width={293} height={59} />
        </a>
      </span>
      <span className={styles.partnerCopy}>
        <a {...PARTNER_LINK_PROPS}>ModelGo.AI</a>
        {t('usage.partner.copyLead')}
        <a {...PARTNER_LINK_PROPS}>{t('usage.partner.cta')}</a>
        {t('usage.partner.copyTail')}
      </span>
    </aside>
  )
}
