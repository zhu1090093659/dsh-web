import type { ReactNode } from 'react'
import { totalTokens } from '../core/ledger.ts'
import type { UsageDayPoint } from '../core/types.ts'
import { formatSpend, type SpendDisplay } from '../core/spend.ts'
import { t } from './locales.ts'
import { formatCount } from './overview-format.ts'
import { formatTokensCompact as formatTokens } from './overview-format.ts'
import styles from './usage.module.css'

function barTitle(day: UsageDayPoint, display?: SpendDisplay): string {
  const totals = day.totals
  const lines = [
    day.date,
    `${t('usage.tokens.total')}: ${totalTokens(totals).toLocaleString('en-US')}`,
    `${t('usage.tokens.input')}: ${totals.inputTokens.toLocaleString('en-US')}`,
    `${t('usage.tokens.cacheRead')}: ${totals.cacheReadTokens.toLocaleString('en-US')}`,
    `${t('usage.tokens.cacheWrite')}: ${totals.cacheWriteTokens.toLocaleString('en-US')}`,
    `${t('usage.tokens.output')}: ${totals.outputTokens.toLocaleString('en-US')}`,
    t('usage.calls', { n: formatCount(totals.calls) }),
  ]
  if (totals.cost > 0) lines.push(`${t('usage.cost.estimate')}: ${formatSpend(totals.cost, display)}`)
  lines.push(t('usage.chart.drill'))
  return lines.join('\n')
}

function showAxisLabel(index: number, count: number): boolean {
  if (count <= 8) return true
  const step = Math.ceil(count / 6)
  return index % step === 0 || index === count - 1
}

export function TrendChart(props: { daily: UsageDayPoint[]; from: string; to: string; display?: SpendDisplay; onSelectDay: (date: string) => void }): ReactNode {
  const { daily, from, to, display, onSelectDay } = props
  const totalsList = daily.map((day) => totalTokens(day.totals))
  const maxDay = Math.max(0, ...totalsList)
  const hasUsage = daily.some((day) => totalTokens(day.totals) > 0 || day.totals.calls > 0)
  const singleDay = from === to ? from : undefined
  const gap = daily.length > 90 ? '1px' : daily.length > 40 ? '2px' : '3px'

  return (
    <section className={styles.trendCard} data-dsh-part="trend-card" aria-label={t('usage.chart.title')}>
      <div className={styles.trendHead}>
        <span className={styles.sectionLabelStatic}>{t('usage.chart.title')}</span>
        <span className={styles.trendHeadRight}>
          {hasUsage && (
            <span className={styles.chartLegend} aria-hidden="true">
              <span className={styles.legendItem}><i className={styles.legendSwatchIn} />{t('usage.tokens.input')}</span>
              <span className={styles.legendItem}><i className={styles.legendSwatchOut} />{t('usage.tokens.output')}</span>
            </span>
          )}
          <span className={styles.trendPeak}>{formatTokens(maxDay)}</span>
        </span>
      </div>
      {!hasUsage
        ? <div className={styles.chartEmpty}>{t('usage.chart.empty')}</div>
        : (
          <>
            <div className={styles.barChart} data-dsh-part="usage-chart" style={{ gap }}>
              {daily.map((day, index) => {
                const dayTotal = totalsList[index] ?? 0
                const outTokens = Math.min(dayTotal, Math.max(0, day.totals.outputTokens))
                const inTokens = Math.max(0, dayTotal - outTokens)
                const heightPct = dayTotal > 0 && maxDay > 0 ? Math.max(3, (dayTotal / maxDay) * 100) : 0
                const outShare = dayTotal > 0 ? (outTokens / dayTotal) * 100 : 0
                const inShare = dayTotal > 0 ? (inTokens / dayTotal) * 100 : 0
                const dimmed = singleDay !== undefined && day.date !== singleDay
                const label = `${day.date} · ${t('usage.tokens.total')} ${formatTokens(dayTotal)} · ${t('usage.calls', { n: formatCount(day.totals.calls) })} · ${t('usage.chart.drill')}`
                return (
                  <button
                    key={day.date}
                    type="button"
                    className={styles.barButton}
                    data-date={day.date}
                    data-selected={singleDay === day.date ? '' : undefined}
                    aria-label={label}
                    aria-pressed={singleDay === day.date}
                    title={barTitle(day, display)}
                    style={{ opacity: dimmed ? 0.5 : 1 }}
                    onClick={() => onSelectDay(day.date)}
                  >
                    <span className={styles.barWell}>
                      <span className={styles.barPillar} style={{ height: `${heightPct}%` }}>
                        <span className={styles.barSegOut} style={{ height: `${outShare}%` }} />
                        <span className={styles.barSegIn} style={{ height: `${inShare}%` }} />
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
            <div className={styles.axisRow} style={{ gap }} aria-hidden="true">
              {daily.map((day, index) => (
                <span
                  key={day.date}
                  className={styles.axisCell}
                  style={{ textAlign: daily.length === 1 ? 'center' : index === 0 ? 'left' : index === daily.length - 1 ? 'right' : 'center' }}
                >
                  {showAxisLabel(index, daily.length) ? day.date.slice(5) : ''}
                </span>
              ))}
            </div>
          </>
        )}
    </section>
  )
}