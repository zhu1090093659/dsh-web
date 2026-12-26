import { useRef, useState, type ReactNode } from 'react'
import { resolvePeriodRange, type PeriodPreset, type PeriodSelection } from '../core/period.ts'
import { formatSpend, type SpendDisplay } from '../core/spend.ts'
import { deepseekPeriodAt } from '../core/pricing.ts'
import { t } from './locales.ts'
import styles from './usage.module.css'
import cardCss from './settings-card.module.css'
import { SegmentGroup } from './SegmentGroup.tsx'
import { PeakBadge, formatClock } from './PeakBadge.tsx'
import { RangeCalendar } from './RangeCalendar.tsx'

const PRESETS: readonly PeriodPreset[] = ['today', '7d', '30d', 'all']

export interface PeriodBarProps {
  from: string
  to: string
  todayKey: string
  firstAvailableDay?: string
  selection: PeriodSelection
  costCny: number
  display?: SpendDisplay
  deepSeekVisible: boolean
  nowMs: number
  refreshing: boolean
  autoRefreshSec: number
  onPreset: (preset: PeriodPreset) => void
  onRange: (range: { from: string; to: string }) => void
  onRefresh: () => void
  onAutoRefresh: (sec: number) => void
}

export function PeriodBar(props: PeriodBarProps): ReactNode {
  const { from, to, todayKey, firstAvailableDay, selection, costCny, display, deepSeekVisible, nowMs, refreshing, autoRefreshSec } = props
  const [calOpen, setCalOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  const activePreset = PRESETS.find((preset) => {
    const range = resolvePeriodRange({ kind: 'preset', preset }, todayKey, firstAvailableDay)
    return range.from === from && range.to === to
  })
  const customLabel = selection.kind === 'range'
    ? (from === to ? from.slice(5) : `${from.slice(5)}~${to.slice(5)}`)
    : t('usage.period.custom')
  const period = deepseekPeriodAt(nowMs)

  return (
    <div className={styles.toolbar} data-dsh-part="header">
      <div className={styles.toolbarRow}>
        <div className={styles.periodRow}>
          <SegmentGroup role="group" aria-label={t('usage.period.pickDays')} className={styles.periodGroup}>
            {PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                className={`${cardCss.segment} ${styles.periodSegment}`}
                aria-pressed={activePreset === preset}
                data-active={activePreset === preset ? '' : undefined}
                onClick={() => props.onPreset(preset)}
              >
                {t('usage.period.' + preset)}
              </button>
            ))}
            <button
              ref={triggerRef}
              type="button"
              className={`${cardCss.segment} ${styles.periodSegment} ${styles.customSegment}`}
              aria-label={t('usage.period.custom')}
              aria-pressed={activePreset === undefined}
              aria-haspopup="dialog"
              aria-expanded={calOpen}
              data-active={activePreset === undefined ? '' : undefined}
              title={t('usage.period.daysPicked', { range: `${from} ~ ${to}` })}
              onClick={() => setCalOpen((open) => !open)}
            >
              <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
                <rect x="2.5" y="3.5" width="11" height="10" rx="2" />
                <path d="M2.5 6.5h11M5.5 2v3M10.5 2v3" />
              </svg>
              <span>{customLabel}</span>
            </button>
          </SegmentGroup>
        </div>

        <div className={styles.toolbarRight}>
          <div className={styles.spendBlock} title={t('usage.cost.hintWindow')}>
            <span className={styles.spendValue}>{formatSpend(costCny, display)}</span>
            <span className={styles.spendLabel}>{t('usage.cost.estimate')}</span>
            {deepSeekVisible && (
              <span className={styles.peakInline}>
                <PeakBadge peak={period.peak} boundaryMs={period.boundaryMs} variant="compact" />
                <span className={styles.peakBoundary}>{t(period.peak ? 'usage.peak.ends' : 'usage.peak.starts', { time: formatClock(period.boundaryMs) })}</span>
              </span>
            )}
          </div>

          <div className={styles.refreshControls}>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={t('usage.refresh.title')}
              title={t('usage.refresh.title')}
              aria-busy={refreshing}
              disabled={refreshing}
              onClick={() => props.onRefresh()}
            >
              <svg className={refreshing ? `${styles.refreshIcon} ${styles.spinning}` : styles.refreshIcon} viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M13.2 8a5.2 5.2 0 1 1-1.5-3.67" />
                <path d="M13.4 2.6v3h-3" />
              </svg>
            </button>
            <select
              className={styles.miniSelect}
              aria-label={t('usage.autoRefresh')}
              title={t('usage.autoRefresh.hint')}
              value={String(autoRefreshSec)}
              onChange={(event) => props.onAutoRefresh(Number(event.target.value))}
            >
              <option value="0">{t('usage.autoRefresh.off')}</option>
              <option value="30">{t('usage.autoRefresh.seconds', { n: 30 })}</option>
              <option value="60">{t('usage.autoRefresh.minutes', { n: 1 })}</option>
              <option value="300">{t('usage.autoRefresh.minutes', { n: 5 })}</option>
            </select>
          </div>
        </div>
      </div>
      {calOpen && (
        <RangeCalendar
          todayKey={todayKey}
          range={{ from, to }}
          triggerRef={triggerRef}
          onSelectRange={props.onRange}
          onClose={() => setCalOpen(false)}
        />
      )}
    </div>
  )
}