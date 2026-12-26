import type { ReactNode } from 'react'
import { cacheHitRate } from '../core/period.ts'
import { totalTokens } from '../core/ledger.ts'
import type { UsageProviderSummary, UsageTokenTotals } from '../core/types.ts'
import { t } from './locales.ts'
import { formatCount, formatPct } from './overview-format.ts'
import { formatTokensCompact as formatTokens } from './overview-format.ts'
import styles from './usage.module.css'

export function UsageKpis(props: { totals: UsageTokenTotals; providers: UsageProviderSummary[] }): ReactNode {
  const { totals, providers } = props
  const rate = cacheHitRate(totals)
  const activeProviders = providers.filter((row) => row.totals.calls > 0).length
  const cacheTip = t('usage.kpi.cacheHitTip', {
    read: formatTokens(totals.cacheReadTokens),
    write: formatTokens(totals.cacheWriteTokens),
    input: formatTokens(totals.inputTokens),
  })
  return (
    <div className={styles.kpiCard} data-dsh-part="today-card">
      <div className={styles.kpiCell} title={cacheTip} data-kpi="total">
        <span className={styles.kpiValue}>{formatTokens(totalTokens(totals))}</span>
        <span className={styles.kpiLabel}>{t('usage.tokens.total')}</span>
        <span className={`${styles.kpiSub} ${styles.kpiSubLines}`}>
          <span className={styles.nowrap}>{`${t('usage.tokens.input')} ${formatTokens(totals.inputTokens)}`}</span>
          <span className={styles.nowrap}>{`${t('usage.tokens.output')} ${formatTokens(totals.outputTokens)}`}</span>
        </span>
      </div>
      <div className={styles.kpiCell} title={cacheTip} data-kpi="cache">
        <span className={styles.kpiValue}>{formatTokens(totals.cacheReadTokens)}</span>
        <span className={styles.kpiLabel}>{t('usage.tokens.cacheRead')}</span>
        <span className={styles.kpiSub}>
          <span className={styles.nowrap}>{rate !== undefined
            ? t('usage.kpi.cacheHit', { p: formatPct(rate * 100) })
            : `${t('usage.tokens.cacheWrite')} ${formatTokens(totals.cacheWriteTokens)}`}</span>
        </span>
      </div>
      <div className={styles.kpiCell} data-kpi="reasoning">
        <span className={styles.kpiValue}>{formatTokens(totals.reasoningTokens)}</span>
        <span className={styles.kpiLabel}>{t('usage.kpi.reasoning')}</span>
        <span className={styles.kpiSub}>{t('usage.kpi.reasoningSub')}</span>
      </div>
      <div className={styles.kpiCell} data-kpi="calls">
        <span className={styles.kpiValue}>{formatCount(totals.calls)}</span>
        <span className={styles.kpiLabel}>{t('usage.kpi.calls')}</span>
        <span className={styles.kpiSub}>{t('usage.kpi.activeProviders', { n: activeProviders })}</span>
      </div>
    </div>
  )
}