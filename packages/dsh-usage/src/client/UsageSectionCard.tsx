import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import type { UsageStoreInstance } from './usage-store.ts'
import { t } from './locales.ts'
import styles from './usage.module.css'
import cardCss from './settings-card.module.css'
import { SegmentGroup } from './SegmentGroup.tsx'
import { HelpHint } from './HelpHint.tsx'
import { UsagePage } from './UsagePage.tsx'
import type { UsageSettingsCardFace } from './usage-settings-card.ts'
import { isDeepSeekProviderRoute } from '../core/adapters.ts'
import { totalTokens, localDateKey } from '../core/ledger.ts'
import { USAGE_AUTO_REFRESH_KEY, USAGE_BREAKDOWN_SORT_KEY, USAGE_PERIOD_STORAGE_KEY, parseAutoRefreshSec, parseBreakdownSort, parseStoredPeriodSelection, resolvePeriodRange, serializePeriodSelection, type BreakdownSort, type PeriodPreset, type PeriodSelection } from '../core/period.ts'
import { voucherData, drawVoucher, faceValue, formatDay, formatDenomination, loadVoucherArt } from './voucher.ts'
import type { ObservedSpendView, UsageDayView, UsageWindowSummary, UsageWindowView } from '../core/types.ts'
import { formatSpend, type SpendDisplay } from '../core/spend.ts'
import { useVisiblePolling } from './visible-polling.ts'
import { fallbackWindowForRange, formatTokensCompact, safeStorageGet, safeStorageSet } from './overview-format.ts'
import { PeriodBar } from './PeriodBar.tsx'
import { QuotaSection } from './QuotaSection.tsx'
import { UsageKpis } from './UsageKpis.tsx'
import { TrendChart } from './TrendChart.tsx'
import { ModelsBreakdown, ProvidersBreakdown } from './BreakdownSection.tsx'

export type { UsageSettings } from './usage-settings-card.ts'

export interface UsageSectionFace {
  store: UsageStoreInstance
  poll: () => void
  refresh: () => void
  loadDay: (date: string) => Promise<UsageDayView>
  settingsCard: UsageSettingsCardFace
  loadWindow?: (range: { from: string; to: string }, signal?: AbortSignal) => Promise<UsageWindowView>
  refreshAsync?: () => Promise<void>
}

export interface UsageSectionProps extends UsageSectionFace {
  close: () => void
}

export const SECTION_POLL_MS = 60_000

const BANK_ALL_DAYS = 'all'
const SECTION_TABS = ['overview', 'bank'] as const
type SectionTab = (typeof SECTION_TABS)[number]

export function formatTokens(value: number): string {
  return formatTokensCompact(value)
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
    Promise.resolve().then(() => loadDay(date)).then(
      (view) => { if (!cancelled) setLoad({ status: 'ready', view }) },
      (error: unknown) => { if (!cancelled) setLoad({ status: 'error', error: error instanceof Error ? error.message : String(error) }) },
    )
    return () => { cancelled = true }
  }, [date, today, loadDay])
  return load
}

interface WindowLoadState {
  key: string
  data?: UsageWindowView
  loading: boolean
  error?: string
}

export function UsageSectionCard(props: UsageSectionProps): ReactNode {
  const { store, poll, loadDay, settingsCard } = props
  const ui = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const card = useSyncExternalStore(settingsCard.store.subscribe, settingsCard.store.getSnapshot)
  const enabled = card.enabled.text !== 'false'
  const rootRef = useVisiblePolling<HTMLUListElement>(enabled, SECTION_POLL_MS, poll)

  const [tab, setTab] = useState<SectionTab>('overview')
  const [bankDay, setBankDay] = useState<string | undefined>(undefined)
  const [selection, setSelection] = useState<PeriodSelection>(() => parseStoredPeriodSelection(safeStorageGet(USAGE_PERIOD_STORAGE_KEY)))
  const [autoRefreshSec, setAutoRefreshSec] = useState<number>(() => parseAutoRefreshSec(safeStorageGet(USAGE_AUTO_REFRESH_KEY)))
  const [sort, setSort] = useState<BreakdownSort>(() => parseBreakdownSort(safeStorageGet(USAGE_BREAKDOWN_SORT_KEY)))
  const [refreshing, setRefreshing] = useState(false)
  const refreshingRef = useRef(false)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [windowRefreshTick, setWindowRefreshTick] = useState(0)
  const [windowState, setWindowState] = useState<WindowLoadState>({ key: '', loading: false })
  const [overviewInViewport, setOverviewInViewport] = useState(true)
  const overviewPanelRef = useRef<HTMLDivElement | null>(null)

  const loadWindowRef = useRef(props.loadWindow)
  loadWindowRef.current = props.loadWindow

  const snapshot = ui.snapshot
  const todayKey = localDateKey(nowMs)
  const firstAvailableDay = snapshot?.usage.availableDays?.[0]
  const resolved = resolvePeriodRange(selection, todayKey, firstAvailableDay)
  const from = resolved.from
  const to = resolved.to
  const windowKey = `${from}..${to}`
  const snapshotUpdatedAt = snapshot?.updatedAt

  useEffect(() => {
    const load = loadWindowRef.current
    if (!enabled || load === undefined) return undefined
    let cancelled = false
    const controller = new AbortController()
    setWindowState((prev) => ({ key: windowKey, data: prev.key === windowKey ? prev.data : undefined, loading: true, error: undefined }))
    Promise.resolve().then(() => load({ from, to }, controller.signal)).then(
      (data) => { if (!cancelled) setWindowState({ key: windowKey, data, loading: false }) },
      (error: unknown) => {
        if (cancelled) return
        if (error instanceof Error && error.name === 'AbortError') return
        const message = error instanceof Error ? error.message : String(error)
        setWindowState((prev) => ({ key: windowKey, data: prev.key === windowKey ? prev.data : undefined, loading: false, error: message }))
      },
    )
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [enabled, from, to, windowKey, windowRefreshTick, snapshotUpdatedAt])

  useEffect(() => {
    if (!enabled) return undefined
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') setNowMs(Date.now())
    }, 60_000)
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') setNowMs(Date.now())
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled])

  useEffect(() => {
    const node = overviewPanelRef.current
    if (!enabled || tab !== 'overview' || node === null || typeof IntersectionObserver === 'undefined') {
      setOverviewInViewport(true)
      return undefined
    }
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) setOverviewInViewport(entry.isIntersecting)
    })
    observer.observe(node)
    return () => { observer.disconnect() }
  }, [enabled, tab])

  useEffect(() => {
    if (!enabled || autoRefreshSec <= 0 || tab !== 'overview' || !overviewInViewport) return undefined
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') setWindowRefreshTick((value) => value + 1)
    }, autoRefreshSec * 1000)
    return () => { window.clearInterval(timer) }
  }, [enabled, autoRefreshSec, tab, overviewInViewport])

  const todayDate = snapshot?.usage.today.date
  const availableDays = snapshot?.usage.availableDays
  const bankSelection = bankDay !== undefined && (bankDay === todayDate || (availableDays ?? []).includes(bankDay)) ? bankDay : undefined
  const bankDayLoad = useDayView(loadDay, bankSelection, todayDate)

  const fallbackWindow = useMemo(
    () => (snapshot === null ? undefined : fallbackWindowForRange(snapshot, from, to)),
    [snapshot, from, to],
  )
  const activeWindow = windowState.key === windowKey && windowState.data !== undefined ? windowState.data : fallbackWindow

  const commitSelection = (next: PeriodSelection): void => {
    setSelection(next)
    safeStorageSet(USAGE_PERIOD_STORAGE_KEY, serializePeriodSelection(next))
  }

  const onManualRefresh = (): void => {
    if (refreshingRef.current) return
    refreshingRef.current = true
    setRefreshing(true)
    const task = props.refreshAsync !== undefined
      ? props.refreshAsync()
      : Promise.resolve().then(() => props.refresh())
    Promise.resolve(task).catch(() => {}).finally(() => {
      refreshingRef.current = false
      setRefreshing(false)
      setWindowRefreshTick((value) => value + 1)
    })
  }

  const onRetry = (): void => {
    try {
      poll()
    } catch {
    }
    setWindowRefreshTick((value) => value + 1)
  }

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
    event.preventDefault()
    const tabs = Array.from(event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])
    const index = tabs.indexOf(event.currentTarget)
    if (index < 0 || tabs.length === 0) return
    const nextIndex = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? tabs.length - 1
        : event.key === 'ArrowRight'
          ? (index + 1) % tabs.length
          : (index - 1 + tabs.length) % tabs.length
    tabs[nextIndex]?.focus()
    tabs[nextIndex]?.click()
  }

  const bankDayView = bankSelection === undefined
    ? undefined
    : bankSelection === todayDate
      ? snapshot?.usage.today
      : bankDayLoad?.view
  const bankWindow = bankSelection === undefined
    ? snapshot?.usage.all ?? snapshot?.usage.range
    : bankDayView === undefined
      ? undefined
      : { from: bankDayView.date, to: bankDayView.date, totals: bankDayView.totals, providers: bankDayView.providers }

  const deepSeekVisible = activeWindow !== undefined && from === todayKey && to === todayKey && snapshot !== null && (
    (snapshot.current.provider !== undefined && isDeepSeekProviderRoute(snapshot.current.provider))
    || snapshot.usage.today.providers.some((row) => isDeepSeekProviderRoute(row.provider))
    || activeWindow.providers.some((row) => isDeepSeekProviderRoute(row.provider))
  )
  const hasUsage = activeWindow !== undefined && (activeWindow.totals.calls > 0 || totalTokens(activeWindow.totals) > 0)
  const bankOptions = snapshot === null
    ? []
    : [...(snapshot.usage.availableDays ?? [])].filter((date) => date !== todayDate).sort().reverse()

  return (
    <UsagePage card={card} face={settingsCard} enabled={enabled} rootRef={rootRef}>
      {enabled
        ? (
          <div className={styles.section}>
            {snapshot !== null && ui.status === 'error' && (
              <div className={styles.inlineError} role="status" data-dsh-part="status-line">
                <span className={styles.errorText}>{t('usage.error', { error: ui.error ?? '' })}</span>
                <button type="button" className={styles.retryBtn} onClick={onRetry}>{t('usage.retry')}</button>
              </div>
            )}

            <SegmentGroup className={styles.tabs} role="tablist" aria-label={t('usage.title')} data-dsh-part="tabs">
              {SECTION_TABS.map((key) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  id={`dsh-usage-tab-${key}`}
                  aria-controls={`dsh-usage-panel-${key}`}
                  aria-selected={tab === key}
                  tabIndex={tab === key ? 0 : -1}
                  className={`${cardCss.segment} ${styles.tab}`}
                  data-active={tab === key ? '' : undefined}
                  onClick={() => setTab(key)}
                  onKeyDown={onTabKeyDown}
                >
                  {t(key === 'overview' ? 'usage.tab.overview' : 'usage.tab.bank')}
                </button>
              ))}
            </SegmentGroup>

            {tab === 'overview' && (
              <div ref={overviewPanelRef} role="tabpanel" id="dsh-usage-panel-overview" aria-labelledby="dsh-usage-tab-overview" className={styles.tabPanel}>
                {snapshot === null
                  ? ui.status === 'error'
                    ? (
                      <div className={styles.errorCard} data-dsh-part="status-line">
                        <span className={styles.errorText}>{t('usage.error', { error: ui.error ?? '' })}</span>
                        <button type="button" className={styles.retryBtn} onClick={onRetry}>{t('usage.retry')}</button>
                      </div>
                    )
                    : (
                      <div className={styles.skeletonWrap} role="status" aria-label={t('usage.loading')} aria-busy="true">
                        <span className={styles.srOnly}>{t('usage.loading')}</span>
                        <div className={styles.skeletonPair}><span className={styles.skeletonBlock} /><span className={styles.skeletonBlock} /></div>
                        <span className={`${styles.skeletonBlock} ${styles.skeletonKpi}`} />
                        <span className={`${styles.skeletonBlock} ${styles.skeletonChart}`} />
                      </div>
                    )
                  : activeWindow !== undefined
                    ? (
                      <>
                        <PeriodBar
                          from={from}
                          to={to}
                          todayKey={todayKey}
                          {...(firstAvailableDay !== undefined ? { firstAvailableDay } : {})}
                          selection={selection}
                          costCny={activeWindow.totals.cost}
                          {...(snapshot.display !== undefined ? { display: snapshot.display } : {})}
                          deepSeekVisible={deepSeekVisible}
                          nowMs={nowMs}
                          refreshing={refreshing}
                          autoRefreshSec={autoRefreshSec}
                          onPreset={(preset: PeriodPreset) => commitSelection({ kind: 'preset', preset })}
                          onRange={(next) => commitSelection({ kind: 'range', from: next.from, to: next.to })}
                          onRefresh={onManualRefresh}
                          onAutoRefresh={(sec) => {
                            setAutoRefreshSec(sec)
                            safeStorageSet(USAGE_AUTO_REFRESH_KEY, String(sec))
                          }}
                        />
                        {windowState.key === windowKey && windowState.error !== undefined && (
                          <div className={styles.inlineError} role="status">
                            <span className={styles.errorText}>{t('usage.error', { error: windowState.error })}</span>
                            <button type="button" className={styles.retryBtn} onClick={() => setWindowRefreshTick((value) => value + 1)}>{t('usage.retry')}</button>
                          </div>
                        )}
                        <QuotaSection providers={snapshot.providers} currentProvider={snapshot.current.provider} nowMs={nowMs} />
                        <UsageKpis totals={activeWindow.totals} providers={activeWindow.providers} />
                        {activeWindow.from !== activeWindow.to && <TrendChart daily={activeWindow.daily} display={snapshot.display} onSelectDay={(date) => commitSelection({ kind: 'range', from: date, to: date })} />}
                        <ProvidersBreakdown
                          providers={activeWindow.providers}
                          allProviders={snapshot.providers}
                          currentProvider={snapshot.current.provider}
                          grandTotal={totalTokens(activeWindow.totals)}
                          hasUsage={hasUsage}
                          sort={sort}
                          onSortChange={(next) => { setSort(next); safeStorageSet(USAGE_BREAKDOWN_SORT_KEY, next) }}
                          display={snapshot.display}
                        />
                        <ModelsBreakdown
                          providers={activeWindow.providers}
                          allProviders={snapshot.providers}
                          grandTotal={totalTokens(activeWindow.totals)}
                          hasUsage={hasUsage}
                          sort={sort}
                          onSortChange={(next) => { setSort(next); safeStorageSet(USAGE_BREAKDOWN_SORT_KEY, next) }}
                          display={snapshot.display}
                        />
                      </>
                    )
                    : null}
              </div>
            )}

            {tab === 'bank' && (
              <div role="tabpanel" id="dsh-usage-panel-bank" aria-labelledby="dsh-usage-tab-bank" className={styles.tabPanel}>
                {snapshot === null
                  ? (
                    <div className={styles.errorCard} data-dsh-part="status-line">
                      <span className={styles.muted}>{ui.status === 'error' ? t('usage.error', { error: ui.error ?? '' }) : t('usage.loading')}</span>
                      {ui.status === 'error' && <button type="button" className={styles.retryBtn} onClick={onRetry}>{t('usage.retry')}</button>}
                    </div>
                  )
                  : (
                    <>
                      <div className={styles.bankToolbar}>
                        <label className={styles.bankLabel} htmlFor="dsh-usage-day-bank">{t('usage.day.label')}</label>
                        <select
                          id="dsh-usage-day-bank"
                          className={styles.bankSelect}
                          value={bankSelection ?? BANK_ALL_DAYS}
                          onChange={(event) => {
                            const value = event.target.value
                            setBankDay(value === BANK_ALL_DAYS ? undefined : value)
                          }}
                        >
                          <option value={BANK_ALL_DAYS}>{t('usage.bank.windowAll')}</option>
                          {todayDate !== undefined && <option value={todayDate}>{t('usage.day.today')}</option>}
                          {bankOptions.map((date) => <option key={date} value={date}>{date}</option>)}
                        </select>
                      </div>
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
            )}
          </div>
        )
        : null}
    </UsagePage>
  )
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
        } catch (drawFailure) {
          if (!cancelled) setDrawError(drawFailure instanceof Error ? drawFailure.message : String(drawFailure))
        }
      }
    }, (artFailure: unknown) => {
      if (!cancelled) setDrawError(artFailure instanceof Error ? artFailure.message : String(artFailure))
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
      <div className={cardCss.labelGroup}>
        <span className={styles.cardTitle}>{t('usage.bank.title')}</span>
        <HelpHint content={t('usage.bank.hint')} label={`? ${t('usage.bank.title')}`} />
      </div>
      {error !== undefined
        ? <span className={styles.errorLine}>{t('usage.day.error', { error })}</span>
        : loading === true
          ? <span className={styles.muted}>{t('usage.day.loading')}</span>
          : data === undefined
            ? <span className={styles.muted}>{t('usage.bank.noUsage')}</span>
            : <>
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
