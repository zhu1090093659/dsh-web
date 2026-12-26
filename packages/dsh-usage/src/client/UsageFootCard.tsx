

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
import { useVisiblePolling } from './visible-polling.ts'
import { UsageUpdateNotice } from './UsageUpdateNotice.tsx'


export interface UsageFootCardProps {

  store: UsageStoreInstance

  poll: () => void

  onOpen: () => void

  settings: ConfigForm<UsageSettings>

  locale?: { subscribe(listener: () => void): () => void }
}


export const FOOT_CARD_POLL_MS = 300_000


export const FOOT_CARD_COLLAPSED_KEY = 'dsh-usage.foot-card.collapsed'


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


function headline(snapshot: UsageOverviewView): { label: string; shortLabel: string; value: string; tokenFallback: boolean; provider?: string } {
  const totals = snapshot.usage.today.totals
  if (totals.cost > 0) return { label: t('usage.foot.costEstimate'), shortLabel: t('usage.foot.cost'), value: formatSpend(totals.cost, snapshot.display), tokenFallback: false, provider: spendProvider(snapshot) }
  if (totals.calls > 0) return { label: t('usage.today'), shortLabel: t('usage.today'), value: formatTokens(totalTokens(totals)) + ' tokens', tokenFallback: true }
  return { label: t('usage.foot.costEstimate'), shortLabel: t('usage.foot.cost'), value: formatSpend(0, snapshot.display), tokenFallback: false }
}


function usageLine(snapshot: UsageOverviewView, tokenFallback: boolean): string {
  const totals = snapshot.usage.today.totals
  if (totals.calls === 0) return t('usage.foot.noData')
  const calls = t('usage.calls', { n: formatTokens(totals.calls) })
  return tokenFallback ? calls : formatTokens(totalTokens(totals)) + ' tokens · ' + calls
}


function balanceRows(snapshot: UsageOverviewView): ProviderSnapshotView[] {
  return snapshot.providers.filter(balanceRow)
}


function balanceLine(snapshot: UsageOverviewView): string | undefined {
  const rows = balanceRows(snapshot)
  if (rows.length === 0) return undefined
  const route = spendRoute(snapshot)
  const primary = rows.find((row) => row.provider === route) ?? rows[0]
  const line = providerDisplayName(primary.provider, primary.displayName) + ' ' + formatBalance(primary.balance!)
  return rows.length > 1 ? line + ' +' + String(rows.length - 1) : line
}


function balanceTitle(snapshot: UsageOverviewView): string | undefined {
  const rows = balanceRows(snapshot)
  if (rows.length === 0) return undefined
  return rows.map((row) => providerDisplayName(row.provider, row.displayName) + ' ' + formatBalance(row.balance!)).join(' · ')
}


function updatedLabel(updatedAt: number): string {
  const age = Date.now() - updatedAt
  if (!Number.isFinite(age) || age < 60_000) return t('usage.foot.updatedNow')
  if (age < 3_600_000) return t('usage.foot.updatedMinutes', { n: Math.floor(age / 60_000) })
  return t('usage.updated', { time: formatClock(updatedAt) })
}


function updatedTitle(updatedAt: number): string {
  try {
    return new Date(updatedAt).toLocaleString()
  } catch {
    return ''
  }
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
  const hiddenRoute = ui.snapshot === null && ui.status === 'error' && /failed: 404/.test(ui.error ?? '')
  const rootRef = useVisiblePolling<HTMLDivElement>(enabled && !hiddenRoute, FOOT_CARD_POLL_MS, poll)


  const [collapsed, setCollapsed] = useState(readFootCardCollapsed)
  const toggleCollapsed = (): void => {
    setCollapsed((current) => {
      writeFootCardCollapsed(!current)
      return !current
    })
  }


  if (!enabled) return null
  const snapshot = ui.snapshot

  if (hiddenRoute) return null
  const updateNotice = <UsageUpdateNotice />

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
      <div ref={rootRef} className={cardClass(collapsed)} data-dsh-plugin="usage" data-dsh-part="foot-card">
        {updateNotice}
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
      <div ref={rootRef} className={cardClass(true)} data-dsh-plugin="usage" data-dsh-part="foot-card">
        {updateNotice}
        <button type="button" className={styles.footMain} data-dsh-part="foot-card-main" aria-label={t('usage.foot.open')} title={t('usage.foot.open')} onClick={onOpen}>
          <span className={styles.footStrip} data-dsh-part="foot-card-strip">
            <GaugeIcon />
            {head.provider !== undefined && <span className={styles.footStripProvider}>{head.provider}</span>}
            {period !== undefined && <PeakBadge peak={period.peak} boundaryMs={period.boundaryMs} variant="compact" />}
            <span className={styles.footStripLabel}>{head.shortLabel}</span>
            <span className={styles.footStripValue}>{head.value}</span>
          </span>
        </button>
        {toggle}
      </div>
    )
  }

  return (
    <div ref={rootRef} className={cardClass(false)} data-dsh-plugin="usage" data-dsh-part="foot-card">
      {updateNotice}
      <button type="button" className={styles.footMain} data-dsh-part="foot-card-main" aria-label={t('usage.foot.open')} title={t('usage.foot.open')} onClick={onOpen}>
        <span className={styles.footHead}>
          <span className={styles.footTitle} title={t(head.tokenFallback ? 'usage.foot.tokensHint' : 'usage.foot.costHint')}><GaugeIcon />{head.label}</span>
          <span className={styles.footValue}>{head.value}</span>
        </span>
        <span className={styles.footLine} data-dsh-part="foot-card-usage" title={t('usage.foot.tokensHint')}>{usageLine(snapshot, head.tokenFallback)}</span>
        {balances !== undefined && <span className={styles.footLine} data-dsh-part="foot-card-balances" title={balanceTitle(snapshot)}>{balances}</span>}
        <span className={styles.footTail}>
          {period !== undefined && (
            <span className={styles.footPeak}>
              <PeakBadge peak={period.peak} boundaryMs={period.boundaryMs} variant="compact" />
              <span className={styles.footPeakClock}>
                {t(period.peak ? 'usage.peak.ends' : 'usage.peak.starts', { time: formatClock(period.boundaryMs) })}
              </span>
            </span>
          )}
          <span className={styles.footMeta} title={updatedTitle(snapshot.updatedAt)}>{updatedLabel(snapshot.updatedAt)}</span>
        </span>
      </button>
      {toggle}
    </div>
  )
}
