

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { UsageStoreInstance } from './usage-store.ts'
import { providerDisplayName, t } from './locales.ts'
import styles from './usage.module.css'
import cardCss from './settings-card.module.css'
import { PeakBadge } from './PeakBadge.tsx'
import { SegmentGroup } from './SegmentGroup.tsx'
import { UsagePage } from './UsagePage.tsx'
import type { UsageSettingsCardFace } from './usage-settings-card.ts'
import { isDeepSeekProviderRoute } from '../core/adapters.ts'
import { deepseekPeriodAt } from '../core/pricing.ts'
import { voucherData, drawVoucher, faceValue, formatDay, formatDenomination, loadVoucherArt } from './voucher.ts'
import type { ObservedSpendView, ProviderSnapshotView, UsageDayView, UsageOverviewView, UsageProviderSummary, UsageTokenTotals, UsageWindowSummary } from '../core/types.ts'
import { formatSpend, type SpendDisplay } from '../core/spend.ts'

export type { UsageSettings } from './usage-settings-card.ts'


export interface UsageSectionFace {

  store: UsageStoreInstance

  poll: () => void

  refresh: () => void

  loadDay: (date: string) => Promise<UsageDayView>

  settingsCard: UsageSettingsCardFace
}

export interface UsageSectionProps extends UsageSectionFace {

  close: () => void
}


const SECTION_POLL_MS = 10_000


const BANK_ALL_DAYS = 'all'


export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value < 1000) return String(value)
  if (value < 1_000_000) return trim(value / 1000) + 'k'
  if (value < 1_000_000_000) return trim(value / 1_000_000) + 'M'
  return trim(value / 1_000_000_000) + 'B'
}

function trim(value: number): string {
  return value >= 100 ? String(Math.round(value)) : value.toFixed(value >= 10 ? 1 : 2).replace(/\.?0+$/, '')
}

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString()
  } catch {
    return ''
  }
}

function toneClass(percent: number): string {
  if (percent >= 90) return styles.barLow
  if (percent >= 70) return styles.barWarn
  return styles.barFill
}


function isConfigured(provider: ProviderSnapshotView): boolean {

  return provider.credential !== 'none'
}

function TotalsRow(props: { totals: UsageTokenTotals }): ReactNode {
  const { totals } = props
  return (
    <div className={styles.statRow} data-dsh-layout="usage-totals">
      <div className={styles.stat} data-dsh-stat="total">
        <span className={styles.statValue}>{formatTokens(totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens + totals.outputTokens)}</span>
        <span className={styles.statLabel}>{t('usage.tokens.total')}</span>
      </div>
      <div className={styles.stat} data-dsh-stat="input">
        <span className={styles.statValue}>{formatTokens(totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens)}</span>
        <span className={styles.statLabel}>{t('usage.tokens.input')}</span>
      </div>
      <div className={styles.stat} data-dsh-stat="output">
        <span className={styles.statValue}>{formatTokens(totals.outputTokens)}</span>
        <span className={styles.statLabel}>{t('usage.tokens.output')}</span>
      </div>
      <div className={styles.stat} data-dsh-stat="cache-read">
        <span className={styles.statValue}>{formatTokens(totals.cacheReadTokens)}</span>
        <span className={styles.statLabel}>{t('usage.tokens.cacheRead')}</span>
      </div>
      <div className={styles.stat} data-dsh-stat="cache-write">
        <span className={styles.statValue}>{formatTokens(totals.cacheWriteTokens)}</span>
        <span className={styles.statLabel}>{t('usage.tokens.cacheWrite')}</span>
      </div>
      <div className={styles.stat} data-dsh-stat="calls">
        <span className={styles.statValue}>{formatTokens(totals.calls)}</span>
        <span className={styles.statLabel}>{t('usage.calls', { n: totals.calls })}</span>
      </div>
    </div>
  )
}

function balanceLine(provider: ProviderSnapshotView): ReactNode {
  if (provider.balance !== undefined) {
    return <span className={styles.providerBalance}>{provider.balance.currency.toUpperCase() === 'CNY' ? '¥' : provider.balance.currency.toUpperCase() === 'USD' ? '$' : ''}{provider.balance.totalBalance}{provider.balance.currency.toUpperCase() !== 'CNY' && provider.balance.currency.toUpperCase() !== 'USD' ? ' ' + provider.balance.currency.toUpperCase() : ''}</span>
  }
  if (provider.credential === 'oauth') return <span className={styles.muted}>{t('usage.oauth')}</span>
  if (provider.credential === 'none') return <span className={styles.muted}>{t('usage.balance.noCredential')}</span>

  if (provider.balanceSupported === false) return <span className={styles.muted}>{t('usage.balance.unsupported')}</span>
  if (!provider.supported) return <span className={styles.muted}>{t('usage.balance.unsupported')}</span>
  return null
}

function ProviderRow(props: { provider: ProviderSnapshotView; current?: string }): ReactNode {
  const { provider, current } = props
  return (
    <div className={styles.providerRow} data-dsh-part="provider-row">
      <span className={styles.providerName}>
        {providerDisplayName(provider.provider, provider.displayName)}
        {current === provider.provider && <span className={styles.currentBadge}>{t('usage.current')}</span>}
      </span>
      <span className={styles.providerTokens}>{balanceLine(provider)}</span>
    </div>
  )
}


interface DayLoad {
  status: 'loading' | 'ready' | 'error'

  view?: UsageDayView

  error?: string
}


function useDayView(loadDay: (date: string) => Promise<UsageDayView>, date: string | undefined, today: string | undefined): DayLoad | undefined {
  const [load, setLoad] = useState<DayLoad | undefined>(undefined)
  useEffect(() => {
    if (date === undefined || date === today) {
      setLoad((previous) => (previous === undefined ? previous : undefined))
      return undefined
    }
    let cancelled = false
    setLoad({ status: 'loading' })
    loadDay(date).then(
      (view) => { if (!cancelled) setLoad({ status: 'ready', view }) },
      (error: unknown) => { if (!cancelled) setLoad({ status: 'error', error: error instanceof Error ? error.message : String(error) }) },
    )
    return () => { cancelled = true }
  }, [date, today, loadDay])
  return load
}


function DayPicker(props: {
  value: string
  options: string[]
  today: string

  leading?: { value: string; label: string }
  onSelect: (date: string) => void

  part: string
}): ReactNode {
  const { value, options, today, leading, onSelect, part } = props
  if (options.length === 0) return null
  return (
    <div className={styles.dayPicker}>
      <label className={styles.dayPickerLabel} htmlFor={'dsh-usage-day-' + part}>{t('usage.day.label')}</label>
      <select
        id={'dsh-usage-day-' + part}
        className={styles.daySelect}
        value={value}
        onChange={(event) => { onSelect(event.target.value) }}
      >
        {leading !== undefined && <option value={leading.value}>{leading.label}</option>}
        {options.map((date) => (
          <option key={date} value={date}>{date === today ? t('usage.day.today') : date}</option>
        ))}
      </select>
    </div>
  )
}


export function UsageSectionCard(props: UsageSectionProps): ReactNode {
  const { store, poll, refresh, loadDay, settingsCard } = props
  const ui = useSyncExternalStore(store.subscribe, store.getSnapshot)

  const card = useSyncExternalStore(settingsCard.store.subscribe, settingsCard.store.getSnapshot)
  const [tab, setTab] = useState<UsageTab>('usage')

  const [usageDay, setUsageDay] = useState<string | undefined>(undefined)
  const [bankDay, setBankDay] = useState<string | undefined>(undefined)
  const [refreshing, setRefreshing] = useState(false)
  const enabled = card.enabled.text !== 'false'


  useEffect(() => {

    if (!enabled) return undefined
    poll()
    let timer: number | undefined
    const start = (): void => {
      if (timer === undefined && document.visibilityState === 'visible') timer = window.setInterval(poll, SECTION_POLL_MS)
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

  const snapshot = ui.snapshot
  const todayDate = snapshot?.usage.today.date

  const dayOptions = snapshot === null
    ? []
    : [...new Set([todayDate, ...(snapshot.usage.availableDays ?? [])]
      .filter((date): date is string => date !== undefined))].sort().reverse()

  const usageSelection = usageDay !== undefined && dayOptions.includes(usageDay) ? usageDay : undefined
  const bankSelection = bankDay !== undefined && dayOptions.includes(bankDay) ? bankDay : undefined
  const selectedDay = usageSelection ?? todayDate
  const isToday = selectedDay === todayDate
  const usageDayLoad = useDayView(loadDay, usageSelection, todayDate)
  const bankDayLoad = useDayView(loadDay, bankSelection, todayDate)

  const day = isToday ? snapshot?.usage.today : usageDayLoad?.view
  const bankDayView = bankSelection === undefined
    ? undefined
    : bankSelection === todayDate ? snapshot?.usage.today : bankDayLoad?.view
  const bankWindow = bankSelection === undefined
    ? snapshot?.usage.all ?? snapshot?.usage.range
    : bankDayView === undefined
      ? undefined
      : { from: bankDayView.date, to: bankDayView.date, totals: bankDayView.totals, providers: bankDayView.providers }

  const onRefresh = (): void => {
    setRefreshing(true)
    try {
      refresh()
    } finally {

      window.setTimeout(() => setRefreshing(false), 3000)
    }
  }


  if (!enabled || ui.status === 'error' || snapshot === null) {
    return (
      <UsagePage card={card} face={settingsCard} enabled={enabled}>
        {enabled
          ? (
            <span className={styles.muted} data-dsh-part="status-line">
              {ui.status === 'error' ? t('usage.error', { error: ui.error ?? '' }) : t('usage.loading')}
            </span>
          )
          : null}
      </UsagePage>
    )
  }

  const current = snapshot.current
  const currentProvider = snapshot.providers.find((provider) => provider.provider === current.provider)

  const deepseekPeriod = deepseekPeriodAt(Date.now())
  const deepseekVisible = isToday && ((current.provider !== undefined && isDeepSeekProviderRoute(current.provider))
    || snapshot.usage.today.providers.some((row) => isDeepSeekProviderRoute(row.provider)))

  const planProviders = snapshot.providers.filter((provider) => isConfigured(provider) && (provider.planSupported === true || (provider.planSupported === undefined && provider.plan !== undefined)))

  return (
    <UsagePage card={card} face={settingsCard} enabled={enabled}>
      <div className={styles.section}>
        <div className={styles.header} data-dsh-part="header">
          {}
          <span className={styles.currentProvider}>
            {currentProvider !== undefined
              ? `${providerDisplayName(currentProvider.provider, currentProvider.displayName)}${current.model !== undefined && current.model !== '' ? ' · ' + current.model : ''}`
              : null}
          </span>
          <span className={styles.headerActions}>
            <span className={styles.muted}>{t('usage.updated', { time: formatTime(snapshot.updatedAt) })}</span>
            <button type="button" className={styles.refreshBtn} onClick={onRefresh} disabled={refreshing}>
              {refreshing ? t('usage.refreshing') : t('usage.refresh')}
            </button>
          </span>
        </div>

        <SegmentGroup className={styles.tabs} role="tablist" aria-label={t('usage.title')} data-dsh-part="tabs">
          {USAGE_TABS.map((entry) => (
            <button
              key={entry}
              type="button"
              role="tab"
              aria-selected={tab === entry}
              className={`${cardCss.segment} ${styles.tab}`}
              data-active={tab === entry ? '' : undefined}
              onClick={() => setTab(entry)}
            >
              {t(`usage.tab.${entry}`)}
            </button>
          ))}
        </SegmentGroup>

        {tab === 'usage' && (
          <>
            <div className={styles.usageSummaryGrid} data-dsh-layout="summary-grid">
            <div className={styles.card} data-dsh-part="today-card">
              <span className={styles.cardTitle}>{isToday ? t('usage.today') : t('usage.day.title', { date: selectedDay ?? '' })}</span>
              <DayPicker
                part="usage"
                value={selectedDay ?? ''}
                options={dayOptions}
                today={todayDate ?? ''}
                onSelect={(date) => { setUsageDay(date === todayDate ? undefined : date) }}
              />
              {deepseekVisible && (
                <PeakBadge peak={deepseekPeriod.peak} boundaryMs={deepseekPeriod.boundaryMs} variant="full" />
              )}
              {usageDayLoad?.status === 'error'
                ? <span className={styles.errorLine}>{t('usage.day.error', { error: usageDayLoad.error ?? '' })}</span>
                : day === undefined
                  ? <span className={styles.muted}>{t('usage.day.loading')}</span>
                  : day.totals.calls === 0
                    ? <span className={styles.muted}>{isToday ? t('usage.noData') : t('usage.day.empty')}</span>
                    : <TotalsRow totals={day.totals} />}
              {(day?.totals.cost ?? 0) > 0 && (
                <div className={styles.providerRow} data-dsh-part="today-cost">
                  <span className={styles.providerName}>{isToday ? t('usage.today.cost') : t('usage.day.cost')}</span>
                  <span className={styles.providerTokens}>{formatSpend(day?.totals.cost ?? 0, snapshot.display)}</span>
                </div>
              )}
              {(day?.providers.length ?? 0) > 0 && (
                <div data-dsh-part="provider-list">
                  {(day?.providers ?? []).map((row) => (
                    <div key={row.provider} className={styles.providerRow}>
                      <span className={styles.providerName}>
                        {providerDisplayName(row.provider, snapshot.providers.find((provider) => provider.provider === row.provider)?.displayName ?? row.provider)}
                        {current.provider === row.provider && <span className={styles.currentBadge}>{t('usage.current')}</span>}
                      </span>
                      <span className={styles.providerTokens}>{formatTokens(row.totals.inputTokens + row.totals.cacheReadTokens + row.totals.cacheWriteTokens + row.totals.outputTokens)} · {t('usage.calls', { n: row.totals.calls })}{row.totals.cost > 0 ? ` · ${formatSpend(row.totals.cost, snapshot.display)}` : ''}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className={styles.card} data-dsh-part="balance-card">
              <span className={styles.cardTitle}>{t('usage.balance')}</span>
              {(() => {
                const configured = snapshot.providers.filter(isConfigured)

                const rows = configured.filter((provider) => provider.balanceSupported === true || provider.balanceSupported === false || (provider.balanceSupported === undefined && provider.supported))
                if (rows.length === 0) {
                  return <span className={styles.muted}>{configured.length === 0 ? t('usage.balance.noneConfigured') : t('usage.balance.unsupported')}</span>
                }
                return rows.map((provider) => (
                  <ProviderRow key={provider.provider} provider={provider} current={current.provider} />
                ))
              })()}
              {snapshot.providers.some((provider) => isConfigured(provider) && provider.error !== undefined) && (
                <span className={styles.errorLine}>
                  {snapshot.providers.filter((provider) => isConfigured(provider) && provider.error !== undefined).map((provider) => `${providerDisplayName(provider.provider, provider.displayName)}: ${t('usage.provider.error', { error: provider.error ?? '' })}`).join(t('usage.errorListSeparator'))}
                </span>
              )}
            </div>
            </div>

            <RangeCard range={snapshot.usage.range} providers={snapshot.providers} currentProvider={current.provider} />
          </>
        )}

        {tab === 'plans' && (
          planProviders.length === 0
            ? <div className={styles.card}><span className={styles.muted}>{t('usage.plan.noneConfigured')}</span></div>
            : planProviders.map((provider) => <PlanCard key={provider.provider} provider={provider} current={current.provider} />)
        )}

        {tab === 'bank' && (
          <>
            <DayPicker
              part="bank"
              value={bankSelection ?? BANK_ALL_DAYS}
              options={dayOptions}
              today={todayDate ?? ''}
              leading={{ value: BANK_ALL_DAYS, label: t('usage.bank.windowAll') }}
              onSelect={(date) => { setBankDay(date === BANK_ALL_DAYS ? undefined : date) }}
            />
            <VoucherCard
              window={bankWindow}

              observedSpend={bankSelection === undefined ? snapshot.usage.observedSpend : undefined}
              loading={bankSelection !== undefined && bankDayLoad?.status === 'loading'}
              display={snapshot.display}
              {...(bankDayLoad?.status === 'error' ? { error: bankDayLoad.error ?? '' } : {})}
            />
          </>
        )}
      </div>
    </UsagePage>
  )
}


const USAGE_TABS = ['usage', 'plans', 'bank'] as const
type UsageTab = (typeof USAGE_TABS)[number]


const CHART_PROVIDER_CAP = 5


function RangeCard(props: { range?: UsageOverviewView['usage']['range']; providers: ProviderSnapshotView[]; currentProvider?: string }): ReactNode {
  const { range, providers, currentProvider } = props
  const [showAllProviders, setShowAllProviders] = useState(false)
  if (range === undefined) return null
  const grandTotal = range.totals.inputTokens + range.totals.outputTokens + range.totals.cacheReadTokens + range.totals.cacheWriteTokens
  const maxProvider = Math.max(1, ...range.providers.map((row) => totalOf(row.totals)))
  const nameOf = (id: string): string => providerDisplayName(id, providers.find((provider) => provider.provider === id)?.displayName ?? id)
  const leadingProviders = range.providers.slice(0, CHART_PROVIDER_CAP)
  const extraCurrent = currentProvider !== undefined && !leadingProviders.some((row) => row.provider === currentProvider)
    ? range.providers.find((row) => row.provider === currentProvider)
    : undefined
  const collapsedProviders = extraCurrent === undefined ? leadingProviders : [...leadingProviders, extraCurrent]
  const visibleProviders = showAllProviders ? range.providers : collapsedProviders
  const hasHiddenProviders = collapsedProviders.length < range.providers.length
  return (
    <div className={styles.card} data-dsh-part="trend-card">
      <span className={styles.cardTitle}>{t('usage.trend')}</span>
      {range.providers.length === 0 || grandTotal === 0
        ? <span className={styles.muted}>{t('usage.noData')}</span>
        : <>
            <div className={styles.chart} data-dsh-part="usage-chart" data-dsh-layout="trend-grid">
              {visibleProviders.map((row) => (
                <ChartProviderRow key={row.provider} row={row} name={nameOf(row.provider)} max={maxProvider} current={currentProvider === row.provider} />
              ))}
              <span className={styles.trendAxis}>
                <span>{range.from.slice(5)}</span>
                <span>{range.to.slice(5)}</span>
              </span>
            </div>
            {range.providers.length > CHART_PROVIDER_CAP && (showAllProviders || hasHiddenProviders) && (
              <div className={styles.trendFooter}>
                <button
                  type="button"
                  className={styles.refreshBtn}
                  aria-expanded={showAllProviders}
                  onClick={() => setShowAllProviders((open) => !open)}
                >
                  {showAllProviders ? t('settings.collapse') : t('usage.trend.showAll', { n: range.providers.length })}
                </button>
              </div>
            )}
          </>}
    </div>
  )
}

function TrendChevron(props: { open: boolean }): ReactNode {
  return (
    <svg className={styles.chartChevron} data-open={props.open ? '' : undefined} viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m4 6 4 4 4-4" />
    </svg>
  )
}

function ChartProviderRow(props: { row: UsageProviderSummary; name: string; max: number; current: boolean }): ReactNode {
  const { row, name, max, current } = props
  const [modelsOpen, setModelsOpen] = useState(false)
  const total = totalOf(row.totals)
  const hasModels = row.models.length > 0
  const maxModel = modelsOpen ? Math.max(1, ...row.models.map((model) => totalOf(model.totals))) : 1
  const head = (
    <span className={styles.chartHead}>
      <span className={styles.providerName}>
        {name}
        {current && <span className={styles.currentBadge}>{t('usage.current')}</span>}
      </span>
      <span className={styles.chartHeadMeta}>
        <span className={styles.chartTokens}>{formatTokens(total)} · {t('usage.calls', { n: row.totals.calls })}</span>
        {hasModels && <TrendChevron open={modelsOpen} />}
      </span>
    </span>
  )
  const bar = (
    <span className={styles.chartBar}>
      <span className={styles.chartFill} style={{ width: `${Math.max(2, Math.round((total / max) * 100))}%` }} />
    </span>
  )
  return (
    <div className={styles.chartProvider} data-dsh-layout="trend-provider" data-provider={row.provider}>
      {hasModels
        ? (
          <button
            type="button"
            className={styles.chartProviderToggle}
            aria-expanded={modelsOpen}
            onClick={() => setModelsOpen((open) => !open)}
          >
            {head}
            {bar}
          </button>
        )
        : <>{head}{bar}</>}
      {modelsOpen && hasModels && (
        <div className={styles.chartModelList}>
          {row.models.map((model) => {
            const modelTotal = totalOf(model.totals)
            return (
              <span key={model.model} className={styles.chartModel} title={`${row.provider} · ${model.model}: ${formatTokens(modelTotal)}`}>
                <span className={styles.chartModelName}>{model.model}</span>
                <span className={styles.chartModelBar}>
                  <span className={styles.chartModelFill} style={{ width: `${Math.max(3, Math.round((modelTotal / maxModel) * 100))}%` }} />
                </span>
                <span className={styles.chartTokens}>{formatTokens(modelTotal)}</span>
              </span>
            )
          })}
        </div>
      )}
    </div>
  )
}


function totalOf(totals: UsageTokenTotals): number {
  return totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens + totals.outputTokens
}


function VoucherCard(props: { window?: UsageWindowSummary; observedSpend?: ObservedSpendView; loading?: boolean; error?: string; display?: SpendDisplay }): ReactNode {
  const { window: ledger, observedSpend, loading, error, display } = props
  const data = voucherData(ledger)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [drawError, setDrawError] = useState<string | undefined>(undefined)
  const dataKey = data === undefined ? '' : `${data.from}|${data.to}|${data.tokens}|${data.calls}|${data.cost}`

  useEffect(() => {
    if (data === undefined) return
    const voucher = data
    let cancelled = false
    loadVoucherArt().then((art) => {
      if (cancelled) return
      const canvas = canvasRef.current
      if (canvas !== null) {
        try {
          drawVoucher(canvas, art, voucher)
        } catch (error) {
          if (!cancelled) setDrawError(error instanceof Error ? error.message : String(error))
        }
      }
    }, (error) => {
      if (!cancelled) setDrawError(error instanceof Error ? error.message : String(error))
    })
    return () => {
      cancelled = true
    }

  }, [dataKey])

  const onSave = (): void => {
    const canvas = canvasRef.current
    if (canvas === null || data === undefined) return
    canvas.toBlob((blob) => {
      if (blob === null) return
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `dsh-whale-voucher-${data.to}.png`
      anchor.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
    }, 'image/png')
  }

  const shareSupported = typeof navigator !== 'undefined' && typeof navigator.canShare === 'function'
  const onShare = (): void => {
    const canvas = canvasRef.current
    if (canvas === null || data === undefined || !shareSupported) return
    canvas.toBlob(async (blob) => {
      if (blob === null) return
      const file = new File([blob], `dsh-whale-voucher-${data.to}.png`, { type: 'image/png' })
      if (!navigator.canShare({ files: [file] })) return
      try {
        await navigator.share({ files: [file], title: t('usage.bank.title') })
      } catch {

      }
    }, 'image/png')
  }

  return (
    <div className={styles.card} data-dsh-part="bank-card">
      <span className={styles.cardTitle}>{t('usage.bank.title')}</span>
      {error !== undefined
        ? <span className={styles.errorLine}>{t('usage.day.error', { error })}</span>
        : loading === true
          ? <span className={styles.muted}>{t('usage.day.loading')}</span>
          : data === undefined
            ? <span className={styles.muted}>{t('usage.bank.noUsage')}</span>
            : <>
            <span className={styles.muted}>{t('usage.bank.hint')}</span>
            <div className={styles.voucherPreview} data-dsh-part="voucher-preview">
              <canvas ref={canvasRef} aria-label={t('usage.bank.title')} />
            </div>
            {drawError !== undefined && <span className={styles.errorLine}>{t('usage.bank.drawError', { error: drawError })}</span>}
            <div className={styles.providerRow}>
              <span className={styles.providerName}>{t('usage.bank.minted', { minted: formatDenomination(faceValue(data.tokens)), tokens: formatTokens(data.tokens) })}</span>
              <span className={styles.providerTokens}>{t('usage.calls', { n: data.calls })}</span>
            </div>
            <span className={styles.muted}>
              {observedSpend !== undefined
                ? t('usage.bank.spend.observed', { cost: formatSpend(observedSpend.cny, display), since: formatDay(observedSpend.since) })
                : t('usage.bank.spend.estimated', { cost: formatSpend(data.cost, display) })}
            </span>
            <span className={styles.muted}>{t('usage.bank.window', { from: data.from, to: data.to })}</span>
            <div className={styles.buttonRow}>
              <button type="button" className={styles.refreshBtn} onClick={onSave}>{t('usage.bank.save')}</button>
              {shareSupported && <button type="button" className={styles.refreshBtn} onClick={onShare}>{t('usage.bank.share')}</button>}
            </div>
          </>}
    </div>
  )
}

function PlanCard(props: { provider: ProviderSnapshotView; current?: string }): ReactNode {
  const { provider, current } = props
  return (
    <div className={`${styles.card} ${styles.planCard}`} data-dsh-part="plan-card">
      <div className={styles.planHead}>
        <span className={styles.planName}>
          {providerDisplayName(provider.provider, provider.displayName)}
          {current === provider.provider && <span className={styles.currentBadge}>{t('usage.current')}</span>}
          {provider.plan?.planName !== undefined ? ` · ${provider.plan.planName}` : ''}
        </span>
      </div>
      {provider.error !== undefined && <span className={styles.errorLine}>{t('usage.provider.error', { error: provider.error })}</span>}
      {provider.credential === 'none' && provider.plan === undefined
        ? <span className={styles.muted}>{t('usage.balance.noCredential')}</span>
        : provider.plan === undefined || provider.plan.windows.length === 0
          ? <span className={styles.muted}>{t('usage.plan.noPlan')}</span>
          : provider.plan.windows.map((window) => (
            <div key={window.key} className={styles.windowRow} data-dsh-part="plan-window">
              <span className={styles.windowLabel}>
                <span>{window.name ?? t(`usage.plan.windows.${window.key}`)}</span>
                <span>{window.percent !== undefined ? `${window.percent >= 10 ? Math.round(window.percent) : window.percent.toFixed(1)}%` : ''}</span>
              </span>
              {window.percent !== undefined && (
                <span className={styles.bar}>
                  <span className={toneClass(window.percent)} style={{ width: `${Math.min(100, Math.max(0, window.percent))}%`, display: 'block' }} />
                </span>
              )}
              {window.resetsAt !== undefined && (
                <span className={styles.resetLine}>{t('usage.plan.reset', { date: new Date(window.resetsAt).toLocaleString() })}</span>
              )}
            </div>
          ))}
    </div>
  )
}
