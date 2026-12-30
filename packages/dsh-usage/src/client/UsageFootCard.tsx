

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
import { parseQuotaShareMode, USAGE_QUOTA_MODE_KEY, type QuotaShareMode } from '../core/period.ts'
import { emptyTotals, type BalanceView, type PlanWindowView, type ProviderSnapshotView, type UsageOverviewView, type UsageTokenTotals } from '../core/types.ts'
import type { ActiveRouteSelection, ActiveRouteSource } from './active-route.ts'
import { formatPct, planWindowLabel, resetCountdownText, safeStorageGet } from './overview-format.ts'
import type { UsageStoreInstance } from './usage-store.ts'
import { useVisiblePolling } from './visible-polling.ts'
import { UsageUpdateNotice } from './UsageUpdateNotice.tsx'


export interface UsageFootCardProps {

  store: UsageStoreInstance

  poll: () => void

  onOpen: () => void

  settings: ConfigForm<UsageSettings>

  locale?: { subscribe(listener: () => void): () => void }

  activeRoute?: ActiveRouteSource
}

const NOOP_SUBSCRIBE = (): (() => void) => () => {}
const NO_ROUTE = (): ActiveRouteSelection | undefined => undefined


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

function providerTodayTotals(snapshot: UsageOverviewView, providerId: string): UsageTokenTotals {
  return snapshot.usage.today.providers.find((row) => row.provider === providerId)?.totals ?? emptyTotals()
}

function usageLineForTotals(totals: UsageTokenTotals): string {
  if (totals.calls === 0) return t('usage.foot.noData')
  return formatTokens(totalTokens(totals)) + ' tokens · ' + t('usage.calls', { n: formatTokens(totals.calls) })
}

function primaryPlanWindow(provider: ProviderSnapshotView | undefined): PlanWindowView | undefined {
  const windows = provider?.plan?.windows ?? []
  const finite = windows.filter((window) => window.percent !== undefined && Number.isFinite(window.percent))
  const pool = finite.length > 0 ? finite : windows
  return pool.find((window) => window.key === '5h') ?? pool[0]
}

function secondaryPlanWindow(provider: ProviderSnapshotView | undefined, primary: PlanWindowView): PlanWindowView | undefined {
  const windows = provider?.plan?.windows ?? []
  return windows.find((window) => window !== primary && window.key !== primary.key && window.percent !== undefined && Number.isFinite(window.percent))
}

function windowShareText(window: PlanWindowView, mode: QuotaShareMode): string {
  if (window.percent === undefined || !Number.isFinite(window.percent)) return '—'
  const used = Math.min(100, Math.max(0, window.percent))
  return formatPct(mode === 'used' ? used : 100 - used)
}

function windowShareLabel(percentText: string, mode: QuotaShareMode): string {
  return t(mode === 'used' ? 'usage.quota.usedPercent' : 'usage.quota.remainingPercent', { p: percentText })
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
  const { store, poll, onOpen, settings, locale, activeRoute } = props
  const ui = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const liveRoute = useSyncExternalStore(activeRoute?.subscribe ?? NOOP_SUBSCRIBE, activeRoute?.getSnapshot ?? NO_ROUTE)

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
  const updateNotice = <UsageUpdateNotice locale={locale} />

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
            ? (
              <span className={styles.footStrip} data-dsh-part="foot-card-strip">
                <GaugeIcon />
                <span className={styles.footStripProvider}>{t('usage.title')}</span>
                <span className={styles.footStripValue} title={quiet}>{quiet}</span>
              </span>
            )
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

  const currentProviderId = liveRoute?.provider ?? snapshot.current.provider
  if (currentProviderId !== undefined && !isDeepSeekProviderRoute(currentProviderId)) {
    const providerRow = snapshot.providers.find((entry) => entry.provider === currentProviderId)
    const name = providerDisplayName(
      currentProviderId,
      providerRow?.displayName || liveRoute?.displayName || (snapshot.current.provider === currentProviderId ? snapshot.current.displayName : undefined) || currentProviderId,
    )
    const currentTotals = providerTodayTotals(snapshot, currentProviderId)
    const activityLine = usageLineForTotals(currentTotals.calls > 0 ? currentTotals : snapshot.usage.today.totals)
    const quotaMode = parseQuotaShareMode(safeStorageGet(USAGE_QUOTA_MODE_KEY))
    const primaryWindow = primaryPlanWindow(providerRow)
    const primaryBalance = providerRow !== undefined && balanceRow(providerRow) ? providerRow.balance : undefined
    const meta = <span className={styles.footMeta} title={updatedTitle(snapshot.updatedAt)}>{updatedLabel(snapshot.updatedAt)}</span>

    let stripLabel: string
    let stripValue: string
    let stripTitle: string
    let headValue: string
    let line1 = activityLine
    let line1Title: string | undefined
    let line2: string | undefined
    let line2Title: string | undefined

    if (primaryWindow !== undefined) {
      const windowLabel = planWindowLabel(primaryWindow)
      const shareText = windowShareText(primaryWindow, quotaMode)
      const countdown = resetCountdownText(primaryWindow, Date.now())
      stripLabel = windowLabel
      stripValue = shareText
      stripTitle = [windowLabel + ' · ' + windowShareLabel(shareText, quotaMode), countdown].filter(Boolean).join(' · ')
      headValue = shareText
      line1 = windowLabel + ' · ' + windowShareLabel(shareText, quotaMode)
      line1Title = countdown
      const secondary = secondaryPlanWindow(providerRow, primaryWindow)
      if (secondary !== undefined) {
        const secondaryText = windowShareText(secondary, quotaMode)
        line2 = planWindowLabel(secondary) + ' · ' + windowShareLabel(secondaryText, quotaMode)
        line2Title = resetCountdownText(secondary, Date.now())
      } else if (primaryBalance !== undefined) {
        line2 = t('usage.balance') + ' ' + formatBalance(primaryBalance)
      }
    } else if (primaryBalance !== undefined) {
      const amount = formatBalance(primaryBalance)
      stripLabel = t('usage.balance')
      stripValue = amount
      stripTitle = t('usage.foot.balanceTitle', { name, amount })
      headValue = amount
      line1Title = t('usage.foot.tokensHint')
    } else {
      stripLabel = t('usage.period.today')
      stripValue = formatTokens(totalTokens(currentTotals.calls > 0 ? currentTotals : snapshot.usage.today.totals))
      stripTitle = activityLine
      headValue = stripValue + ' tokens'
      line1Title = t('usage.foot.tokensHint')
    }

    if (collapsed) {
      return (
        <div ref={rootRef} className={cardClass(true)} data-dsh-plugin="usage" data-dsh-part="foot-card">
          {updateNotice}
          <button type="button" className={styles.footMain} data-dsh-part="foot-card-main" aria-label={t('usage.foot.open')} title={t('usage.foot.open')} onClick={onOpen}>
            <span className={styles.footStrip} data-dsh-part="foot-card-strip">
              <GaugeIcon />
              <span className={styles.footStripProvider} title={name}>{name}</span>
              <span className={styles.footStripLabel}>{stripLabel}</span>
              <span className={styles.footStripValue} title={stripTitle}>{stripValue}</span>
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
            <span className={styles.footTitle} title={name}><GaugeIcon /><span className={styles.footTitleText}>{name}</span></span>
            <span className={styles.footValue}>{headValue}</span>
          </span>
          <span className={styles.footLine} data-dsh-part="foot-card-usage" title={line1Title}>{line1}</span>
          {line2 !== undefined && <span className={styles.footLine} title={line2Title}>{line2}</span>}
          <span className={styles.footTail}>{meta}</span>
        </button>
        {toggle}
      </div>
    )
  }

  const head = headline(snapshot)
  const balances = balanceLine(snapshot)

  const route = currentProviderId ?? spendRoute(snapshot)
  const period = route !== undefined && isDeepSeekProviderRoute(route) ? deepseekPeriodAt(Date.now()) : undefined
  const stripProvider = currentProviderId !== undefined
    ? providerDisplayName(
        currentProviderId,
        snapshot.providers.find((entry) => entry.provider === currentProviderId)?.displayName
          || liveRoute?.displayName
          || (snapshot.current.provider === currentProviderId ? snapshot.current.displayName : undefined)
          || currentProviderId,
      )
    : head.provider

  if (collapsed) {
    return (
      <div ref={rootRef} className={cardClass(true)} data-dsh-plugin="usage" data-dsh-part="foot-card">
        {updateNotice}
        <button type="button" className={styles.footMain} data-dsh-part="foot-card-main" aria-label={t('usage.foot.open')} title={t('usage.foot.open')} onClick={onOpen}>
          <span className={styles.footStrip} data-dsh-part="foot-card-strip">
            <GaugeIcon />
            {stripProvider !== undefined && <span className={styles.footStripProvider}>{stripProvider}</span>}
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
          <span className={styles.footTitle} title={t(head.tokenFallback ? 'usage.foot.tokensHint' : 'usage.foot.costHint')}><GaugeIcon /><span className={styles.footTitleText}>{head.label}</span></span>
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
