import { useState, type ReactNode } from 'react'
import { USAGE_QUOTA_LAYOUT_KEY, USAGE_QUOTA_MODE_KEY, parseQuotaLayoutMode, parseQuotaShareMode, planPace, planWindowElapsedPercent, type QuotaLayoutMode, type QuotaShareMode } from '../core/period.ts'
import type { PlanWindowView, ProviderSnapshotView } from '../core/types.ts'
import { providerDisplayName, t } from './locales.ts'
import { formatClock } from './PeakBadge.tsx'
import { SegmentGroup } from './SegmentGroup.tsx'
import { clampPct, formatBalanceAmount, formatPct, paceDeltaText, paceTitle, planWindowLabel, resetCountdownText, resetExactTitle, safeStorageGet, safeStorageSet } from './overview-format.ts'
import cardCss from './settings-card.module.css'
import styles from './usage.module.css'

function shareProvider(provider: ProviderSnapshotView): boolean {
  if (provider.credential === 'none') return false
  if (provider.plan !== undefined && provider.plan.windows.length > 0) return true
  if (provider.planSupported === true) return true
  if (provider.balance !== undefined) return true
  if (provider.balanceSupported === true) return true
  return provider.error !== undefined
}

function percentLabel(percent: number | undefined, mode: QuotaShareMode): string {
  if (percent === undefined || !Number.isFinite(percent)) return '—'
  const used = clampPct(percent)
  const shown = mode === 'used' ? used : 100 - used
  return t(mode === 'used' ? 'usage.quota.usedPercent' : 'usage.quota.remainingPercent', { p: formatPct(shown) })
}

function fillToneClass(percent: number | undefined): string {
  const used = clampPct(percent ?? 0)
  if (used >= 90) return styles.barLow
  if (used >= 70) return styles.barWarn
  return styles.barFill
}

function balanceSource(provider: ProviderSnapshotView): string | undefined {
  if (provider.balance === undefined) return undefined
  return provider.provider === 'deepseek-account' || provider.credential === 'oauth' ? t('usage.quota.balanceSource.account') : t('usage.quota.balanceSource.api')
}

function Chevron(props: { open: boolean }): ReactNode {
  return (
    <svg className={styles.chevron} data-open={props.open ? '' : undefined} viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m4 6 4 4 4-4" />
    </svg>
  )
}

function WindowCardBlock(props: { window: PlanWindowView; mode: QuotaShareMode; nowMs: number }): ReactNode {
  const { window: w, mode, nowMs } = props
  const text = percentLabel(w.percent, mode)
  const used = clampPct(w.percent ?? 0)
  const fillWidth = w.percent === undefined || !Number.isFinite(w.percent) ? 0 : mode === 'used' ? used : 100 - used
  const elapsed = planWindowElapsedPercent(w, nowMs)
  const countdown = resetCountdownText(w, nowMs)
  const pace = planPace(w, nowMs)
  return (
    <div className={styles.quotaWindow} data-dsh-part="plan-window">
      <div className={styles.quotaWindowTop}>
        <span className={styles.quotaWindowName} title={planWindowLabel(w)}>{planWindowLabel(w)}</span>
        <span className={styles.quotaWindowPct}>{text}</span>
      </div>
      <div
        className={styles.quotaTrack}
        role="progressbar"
        aria-label={text === '—' ? planWindowLabel(w) : text}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(fillWidth)}
      >
        <span className={fillToneClass(w.percent)} style={{ width: `${fillWidth}%`, display: 'block' }} />
        {elapsed !== undefined && (
          <span className={styles.paceTick} style={{ left: `calc(${elapsed.toFixed(2)}% - 1px)` }} title={`${formatClock(nowMs)} · ${formatPct(elapsed)}`} />
        )}
      </div>
      {(countdown !== undefined || pace !== undefined) && (
        <div className={styles.quotaMeta}>
          <span className={styles.quotaCountdown} title={resetExactTitle(w)}>{countdown ?? ''}</span>
          {pace !== undefined && (
            <span className={pace.over ? styles.paceChipOver : styles.paceChip} title={paceTitle(w, nowMs, pace.over, pace.under)}>
              {t('usage.quota.pace', { n: paceDeltaText(pace.points) })}
            </span>
          )}
        </div>
      )}
    </div>
  )
}

function QuotaCard(props: { provider: ProviderSnapshotView; current?: string; mode: QuotaShareMode; nowMs: number }): ReactNode {
  const { provider: p, current, mode, nowMs } = props
  const windows = p.plan?.windows ?? []
  const hasWindows = windows.length > 0
  const name = providerDisplayName(p.provider, p.displayName)
  const source = balanceSource(p)
  const staleAt = p.plan?.updatedAt ?? p.balance?.updatedAt ?? p.updatedAt
  const showNoPlan = !hasWindows && (p.planSupported === true || p.plan !== undefined || p.error !== undefined)
  const showPendingBalance = !hasWindows && p.balance === undefined && p.balanceSupported === true && p.error === undefined

  return (
    <div className={styles.quotaCard} data-dsh-part="plan-card">
      <div className={styles.quotaHead}>
        <div className={styles.quotaTitleLine}>
          <span className={styles.quotaProviderName} title={name}>{name}</span>
          {current === p.provider && <span className={styles.currentBadge}>{t('usage.current')}</span>}
          {p.plan?.planName !== undefined && p.plan.planName.trim() !== '' && <span className={styles.planSubName}>{p.plan.planName}</span>}
        </div>
      </div>
      {hasWindows && (
        <div className={styles.quotaWindowList}>
          {windows.map((w, index) => <WindowCardBlock key={`${w.key}-${index}`} window={w} mode={mode} nowMs={nowMs} />)}
        </div>
      )}
      {p.balance !== undefined && source !== undefined && (
        <div className={styles.balanceRow} data-dsh-part="provider-row">
          <span className={styles.balanceLabel}>{t('usage.balance')}<span className={styles.sourceTag}>{source}</span></span>
          <span className={styles.balanceAmount}>{formatBalanceAmount(p.balance.currency, p.balance.totalBalance)}</span>
        </div>
      )}
      {showNoPlan && <div className={styles.mutedSmall}>{t('usage.plan.noPlan')}</div>}
      {showPendingBalance && (
        <div className={styles.balanceRow} data-dsh-part="provider-row">
          <span className={styles.balanceLabel}>{t('usage.balance')}</span>
          <span className={styles.mutedSmall}>{t('usage.quota.loading')}</span>
        </div>
      )}
      {p.error !== undefined && <div className={styles.errorLine}>{t('usage.provider.error', { error: p.error })}</div>}
      {staleAt !== undefined && Number.isFinite(staleAt) && (
        <div className={styles.staleNote}>{t('usage.quota.staleNote', { time: formatClock(staleAt) })}</div>
      )}
    </div>
  )
}

function QuotaTableRow(props: { provider: ProviderSnapshotView; current?: string; mode: QuotaShareMode; nowMs: number }): ReactNode {
  const { provider: p, current, mode, nowMs } = props
  const windows = p.plan?.windows ?? []
  const name = providerDisplayName(p.provider, p.displayName)
  const source = balanceSource(p)
  if (windows.length === 0) {
    return (
      <div className={styles.tableProviderBlock}>
        <div className={styles.tablePureRow} data-dsh-part="provider-row">
          <span className={styles.quotaTitleLine}>
            <span className={styles.quotaProviderName} title={name}>{name}</span>
            {current === p.provider && <span className={styles.currentBadge}>{t('usage.current')}</span>}
            {source !== undefined && <span className={styles.sourceTag}>{source}</span>}
            {p.balance === undefined && <span className={styles.mutedSmall}>{t('usage.balance')}</span>}
          </span>
          <span className={styles.balanceAmount}>{p.balance !== undefined ? formatBalanceAmount(p.balance.currency, p.balance.totalBalance) : '—'}</span>
        </div>
        {p.balance === undefined && p.planSupported === true && <div className={styles.tableSubLine}>{t('usage.plan.noPlan')}</div>}
        {p.error !== undefined && <div className={`${styles.errorLine} ${styles.tableSubLine}`}>{t('usage.provider.error', { error: p.error })}</div>}
      </div>
    )
  }
  return (
    <div className={styles.tableProviderBlock}>
      <div className={styles.tableGroupHead}>
        <span className={styles.quotaTitleLine}>
          <span className={styles.quotaProviderName} title={name}>{name}</span>
          {current === p.provider && <span className={styles.currentBadge}>{t('usage.current')}</span>}
          {p.plan?.planName !== undefined && p.plan.planName.trim() !== '' && <span className={styles.planSubName}>{p.plan.planName}</span>}
        </span>
        {p.balance !== undefined && (
          <span className={styles.tableBalanceInline}>{t('usage.balance')} <b>{formatBalanceAmount(p.balance.currency, p.balance.totalBalance)}</b></span>
        )}
      </div>
      {windows.map((w, index) => {
        const used = clampPct(w.percent ?? 0)
        const fillWidth = w.percent === undefined || !Number.isFinite(w.percent) ? 0 : mode === 'used' ? used : 100 - used
        const countdown = resetCountdownText(w, nowMs)
        return (
          <div key={`${w.key}-${index}`} className={styles.tableWindowRow} data-dsh-part="plan-window">
            <span className={styles.quotaWindowName} title={planWindowLabel(w)}>{planWindowLabel(w)}</span>
            <span className={styles.quotaTrack} title={countdown}>
              <span className={fillToneClass(w.percent)} style={{ width: `${fillWidth}%`, display: 'block' }} />
            </span>
            <span className={styles.quotaWindowPct} title={[countdown, resetExactTitle(w)].filter(Boolean).join(' · ') || undefined}>{percentLabel(w.percent, mode)}</span>
          </div>
        )
      })}
      {p.error !== undefined && <div className={`${styles.errorLine} ${styles.tableSubLine}`}>{t('usage.provider.error', { error: p.error })}</div>}
    </div>
  )
}

export function QuotaSection(props: { providers: ProviderSnapshotView[]; currentProvider?: string; nowMs: number }): ReactNode {
  const { providers, currentProvider, nowMs } = props
  const [open, setOpen] = useState(true)
  const [layout, setLayout] = useState<QuotaLayoutMode>(() => parseQuotaLayoutMode(safeStorageGet(USAGE_QUOTA_LAYOUT_KEY)))
  const [mode, setMode] = useState<QuotaShareMode>(() => parseQuotaShareMode(safeStorageGet(USAGE_QUOTA_MODE_KEY)))
  const rows = providers.filter(shareProvider)

  const changeLayout = (next: QuotaLayoutMode): void => {
    setLayout(next)
    safeStorageSet(USAGE_QUOTA_LAYOUT_KEY, next)
  }
  const changeMode = (next: QuotaShareMode): void => {
    setMode(next)
    safeStorageSet(USAGE_QUOTA_MODE_KEY, next)
  }

  return (
    <section className={styles.quotaSection} aria-label={t('usage.quota.title')}>
      <div className={styles.sectionBar}>
        <button type="button" className={styles.sectionToggle} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          <Chevron open={open} />
          <span className={styles.sectionLabel}>{t('usage.quota.title')}</span>
        </button>
        <div className={styles.sectionControls} onClick={(event) => event.stopPropagation()}>
          <SegmentGroup role="group" aria-label={`${t('usage.quota.cards')} / ${t('usage.quota.table')}`} className={styles.miniGroup}>
            {(['cards', 'table'] as const).map((value) => (
              <button
                key={value}
                type="button"
                className={`${cardCss.segment} ${styles.miniSegment}`}
                aria-pressed={layout === value}
                data-active={layout === value ? '' : undefined}
                onClick={() => changeLayout(value)}
              >
                {t(value === 'cards' ? 'usage.quota.cards' : 'usage.quota.table')}
              </button>
            ))}
          </SegmentGroup>
          <SegmentGroup role="group" aria-label={`${t('usage.quota.used')} / ${t('usage.quota.remaining')}`} className={styles.miniGroup}>
            {(['used', 'remaining'] as const).map((value) => (
              <button
                key={value}
                type="button"
                className={`${cardCss.segment} ${styles.miniSegment}`}
                aria-pressed={mode === value}
                data-active={mode === value ? '' : undefined}
                onClick={() => changeMode(value)}
              >
                {t(value === 'used' ? 'usage.quota.used' : 'usage.quota.remaining')}
              </button>
            ))}
          </SegmentGroup>
        </div>
      </div>
      {open && (
        rows.length === 0
          ? <div className={styles.emptyBox}>{t('usage.quota.empty')}</div>
          : layout === 'cards'
            ? (
              <div className={styles.quotaGrid}>
                {rows.map((p) => <QuotaCard key={p.provider} provider={p} current={currentProvider} mode={mode} nowMs={nowMs} />)}
              </div>
            )
            : (
              <div className={styles.quotaTable}>
                {rows.map((p) => <QuotaTableRow key={p.provider} provider={p} current={currentProvider} mode={mode} nowMs={nowMs} />)}
              </div>
            )
      )}
    </section>
  )
}