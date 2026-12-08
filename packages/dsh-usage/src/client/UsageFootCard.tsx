

import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { providerDisplayName, t } from './locales.ts'
import styles from './usage.module.css'
import { formatClock, PeakBadge } from './PeakBadge.tsx'
import { formatTokens, type UsageSettings } from './UsageSectionCard.tsx'
import { deepseekPeriodAt } from '../core/pricing.ts'
import { isDeepSeekProviderRoute } from '../core/adapters.ts'
import { totalTokens } from '../core/ledger.ts'
import { formatSpend } from '../core/spend.ts'
import type { BalanceView, ProviderSnapshotView, UsageOverviewView } from '../core/types.ts'
import type { UsageStoreInstance } from './usage-store.ts'


export interface UsageFootCardProps {

  store: UsageStoreInstance

  poll: () => void

  onOpen: () => void

  settings: ConfigForm<UsageSettings>

  locale?: { subscribe(listener: () => void): () => void }
}


export const FOOT_CARD_POLL_MS = 30_000


export const FOOT_CARD_COLLAPSED_KEY = 'dsh-usage.foot-card.collapsed'


const BALANCE_CAP = 2


export function readFootCardCollapsed(): boolean {
  try {
    return window.localStorage.getItem(FOOT_CARD_COLLAPSED_KEY) === '1'
  } catch {

    return false
  }
}


function writeFootCardCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(FOOT_CARD_COLLAPSED_KEY, collapsed ? '1' : '0')
  } catch {

  }
}


function GaugeIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 12.5a7 7 0 0 1 11 -4.3" />
      <path d="M8 12.5V8.2l2.9-2.1" />
      <circle cx="8" cy="12.5" r="1" />
    </svg>
  )
}


function ChevronIcon(props: { collapsed: boolean }): ReactNode {
  return props.collapsed
    ? (
      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m4 10 4-4 4 4" />
      </svg>
    )
    : (
      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m4 6 4 4 4-4" />
      </svg>
    )
}


function balanceRow(provider: ProviderSnapshotView): boolean {
  const supported = provider.balanceSupported === true || (provider.balanceSupported === undefined && provider.supported)
  return provider.credential !== 'none' && supported && provider.balance !== undefined
}


function formatBalance(balance: BalanceView): string {
  const currency = balance.currency.toUpperCase()
  if (currency === 'CNY') return '¥' + balance.totalBalance
  if (currency === 'USD') return '$' + balance.totalBalance
  return currency + ' ' + balance.totalBalance
}


function spendRoute(snapshot: UsageOverviewView): string | undefined {
  let top: UsageOverviewView['usage']['today']['providers'][number] | undefined
  for (const row of snapshot.usage.today.providers) {
    if (row.totals.cost <= 0) continue
    if (top === undefined || row.totals.cost > top.totals.cost) top = row
  }
  return top?.provider ?? snapshot.current.provider
}


function spendProvider(snapshot: UsageOverviewView): string | undefined {
  const route = spendRoute(snapshot)
  if (route === undefined) return undefined
  const displayName = snapshot.providers.find((entry) => entry.provider === route)?.displayName
    ?? (route === snapshot.current.provider ? snapshot.current.displayName : undefined)
  return displayName === undefined ? route : providerDisplayName(route, displayName)
}


function headline(snapshot: UsageOverviewView): { label: string; value: string; tokenFallback: boolean; provider?: string } {
  const totals = snapshot.usage.today.totals
  if (totals.cost > 0) return { label: t('usage.foot.cost'), value: formatSpend(totals.cost, snapshot.display), tokenFallback: false, provider: spendProvider(snapshot) }
  if (totals.calls > 0) return { label: t('usage.today'), value: formatTokens(totalTokens(totals)) + ' tokens', tokenFallback: true }
  return { label: t('usage.foot.cost'), value: formatSpend(0, snapshot.display), tokenFallback: false }
}


function usageLine(snapshot: UsageOverviewView, tokenFallback: boolean): string {
  const totals = snapshot.usage.today.totals
  if (totals.calls === 0) return t('usage.foot.noData')
  const calls = t('usage.calls', { n: totals.calls })
  return tokenFallback ? calls : formatTokens(totalTokens(totals)) + ' tokens · ' + calls
}


function balanceLine(snapshot: UsageOverviewView): string | undefined {
  const rows = snapshot.providers.filter(balanceRow)
  if (rows.length === 0) return undefined
  const shown = rows.slice(0, BALANCE_CAP).map((provider) => providerDisplayName(provider.provider, provider.displayName) + ' ' + formatBalance(provider.balance!))
  return shown.join(' · ') + (rows.length > BALANCE_CAP ? ' +' + String(rows.length - BALANCE_CAP) : '')
}


function cardClass(collapsed: boolean): string {
  return collapsed ? styles.footCard + ' ' + styles.footCardCollapsed : styles.footCard
}


export function UsageFootCard(props: UsageFootCardProps): ReactNode {
  const { store, poll, onOpen, settings, locale } = props
  const ui = useSyncExternalStore(store.subscribe, store.getSnapshot)

  const [, bump] = useState(0)
  useEffect(() => settings.subscribe(() => bump((count) => count + 1)), [settings])
  useEffect(() => locale?.subscribe(() => bump((count) => count + 1)), [locale])
  const enabled = settings.getSnapshot().value?.enabled ?? true


  const [collapsed, setCollapsed] = useState(readFootCardCollapsed)
  const toggleCollapsed = (): void => {
    setCollapsed((current) => {
      writeFootCardCollapsed(!current)
      return !current
    })
  }


  useEffect(() => {
    if (!enabled) return undefined
    poll()
    let timer: number | undefined
    const start = (): void => {
      if (timer === undefined && document.visibilityState === 'visible') timer = window.setInterval(poll, FOOT_CARD_POLL_MS)
    }
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') {
        poll()
        start()
      } else if (timer !== undefined) {
        window.clearInterval(timer)
        timer = undefined
      }
    }
    start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      if (timer !== undefined) window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [poll, enabled])

  if (!enabled) return null
  const snapshot = ui.snapshot

  if (snapshot === null && ui.status === 'error' && /failed: 404/.test(ui.error ?? '')) return null

  const toggle = (
    <button
      type="button"
      className={styles.footToggle}
      data-dsh-part="foot-card-toggle"
      aria-label={t(collapsed ? 'usage.foot.expand' : 'usage.foot.collapse')}
      title={t(collapsed ? 'usage.foot.expand' : 'usage.foot.collapse')}
      onClick={toggleCollapsed}
    >
      <ChevronIcon collapsed={collapsed} />
    </button>
  )

  if (snapshot === null) {
    const quiet = ui.status === 'error' ? t('usage.error', { error: ui.error ?? '' }) : t('usage.loading')
    return (
      <div className={cardClass(collapsed)} data-dsh-plugin="usage" data-dsh-part="foot-card">
        <button type="button" className={styles.footMain} data-dsh-part="foot-card-main" aria-label={t('usage.foot.open')} title={t('usage.foot.open')} onClick={onOpen}>
          {collapsed
            ? <span className={styles.footStrip} data-dsh-part="foot-card-strip"><GaugeIcon /><span className={styles.footStripValue}>—</span></span>
            : (
              <>
                <span className={styles.footHead}>
                  <span className={styles.footTitle}><GaugeIcon />{t('usage.title')}</span>
                </span>
                <span className={styles.footLine}>{quiet}</span>
              </>
            )}
        </button>
        {toggle}
      </div>
    )
  }

  const head = headline(snapshot)
  const balances = balanceLine(snapshot)

  const route = spendRoute(snapshot)
  const period = route !== undefined && isDeepSeekProviderRoute(route) ? deepseekPeriodAt(Date.now()) : undefined

  if (collapsed) {
    return (
      <div className={cardClass(true)} data-dsh-plugin="usage" data-dsh-part="foot-card">
        <button type="button" className={styles.footMain} data-dsh-part="foot-card-main" aria-label={t('usage.foot.open')} title={t('usage.foot.open')} onClick={onOpen}>
          <span className={styles.footStrip} data-dsh-part="foot-card-strip">
            <GaugeIcon />
            {head.provider !== undefined && <span className={styles.footStripProvider}>{head.provider}</span>}
            {period !== undefined && <PeakBadge peak={period.peak} boundaryMs={period.boundaryMs} variant="compact" />}
            <span className={styles.footStripLabel}>{head.label}</span>
            <span className={styles.footStripValue}>{head.value}</span>
          </span>
        </button>
        {toggle}
      </div>
    )
  }

  return (
    <div className={cardClass(false)} data-dsh-plugin="usage" data-dsh-part="foot-card">
      <button type="button" className={styles.footMain} data-dsh-part="foot-card-main" aria-label={t('usage.foot.open')} title={t('usage.foot.open')} onClick={onOpen}>
        <span className={styles.footHead}>
          <span className={styles.footTitle}><GaugeIcon />{head.label}</span>
          <span className={styles.footValue}>{head.value}</span>
        </span>
        <span className={styles.footLine} data-dsh-part="foot-card-usage">{usageLine(snapshot, head.tokenFallback)}</span>
        {balances !== undefined && <span className={styles.footLine} data-dsh-part="foot-card-balances">{balances}</span>}
        {period !== undefined && (
          <span className={styles.footPeak}>
            <PeakBadge peak={period.peak} boundaryMs={period.boundaryMs} variant="compact" />
            <span className={styles.footPeakClock}>
              {t(period.peak ? 'usage.peak.ends' : 'usage.peak.starts', { time: formatClock(period.boundaryMs) })}
            </span>
          </span>
        )}
        <span className={styles.footMeta}>{t('usage.updated', { time: formatClock(snapshot.updatedAt) })}</span>
      </button>
      {toggle}
    </div>
  )
}
