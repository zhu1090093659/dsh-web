import { useState, type ReactNode } from 'react'
import { cacheHitRate, collectModelBreakdown, sortProvidersForBreakdown, type BreakdownSort } from '../core/period.ts'
import { totalTokens } from '../core/ledger.ts'
import type { ProviderSnapshotView, UsageProviderSummary, UsageTokenTotals } from '../core/types.ts'
import { formatSpend, type SpendDisplay } from '../core/spend.ts'
import { providerDisplayName, t } from './locales.ts'
import { formatCount, formatPct, formatTokensCompact as formatTokens } from './overview-format.ts'
import styles from './usage.module.css'
import { HelpHint } from './HelpHint.tsx'

const PROVIDER_CAP = 5
const MODEL_CAP = 8

function friendlyProviderName(id: string, allProviders: ProviderSnapshotView[]): string {
  const found = allProviders.find((p) => p.provider === id)
  return providerDisplayName(id, found?.displayName ?? id)
}

function Chevron(props: { open: boolean }): ReactNode {
  return (
    <svg className={styles.chevron} data-open={props.open ? '' : undefined} viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m4 6 4 4 4-4" />
    </svg>
  )
}

export function BreakdownSortSelect(props: { sort: BreakdownSort; onChange: (sort: BreakdownSort) => void }): ReactNode {
  return (
    <select
      className={styles.miniSelect}
      aria-label={t('usage.breakdown.sortLabel')}
      title={t('usage.breakdown.sortLabel')}
      value={props.sort}
      onChange={(event) => {
        const value = event.target.value
        props.onChange(value === 'calls' || value === 'cost' ? value : 'tokens')
      }}
    >
      <option value="tokens">{t('usage.breakdown.sort.tokens')}</option>
      <option value="calls">{t('usage.breakdown.sort.calls')}</option>
      <option value="cost">{t('usage.breakdown.sort.cost')}</option>
    </select>
  )
}

function ShareNumbers(props: { totals: UsageTokenTotals; grandTotal: number; display?: SpendDisplay; current?: boolean }): ReactNode {
  const { totals, grandTotal, display, current } = props
  const tokens = totalTokens(totals)
  const sharePct = grandTotal > 0 && tokens > 0 ? (tokens / grandTotal) * 100 : 0
  const barWidth = tokens > 0 ? Math.max(2, Math.round(sharePct)) : 0
  const rate = cacheHitRate(totals)
  const lowHit = totals.calls >= 5 && rate !== undefined && rate < 0.5
  return (
    <>
      <div className={styles.shareBarWrap}>
        <div className={styles.shareTrack} title={t('usage.breakdown.share', { p: formatPct(sharePct) })}>
          <span className={styles.shareFill} data-current={current ? '' : undefined} style={{ width: `${barWidth}%` }} />
        </div>
      </div>
      <div className={styles.breakdownNum}>
        <div className={styles.breakdownNumTop}>
          <span className={styles.breakdownTokens}>{formatTokens(tokens)}</span>
          {totals.cost > 0 && <span className={styles.costInline}>{formatSpend(totals.cost, display)}</span>}
        </div>
        <div className={styles.breakdownSubRight}>
          <span className={styles.nowrap}>{`${t('usage.tokens.input')} ${formatTokens(totals.inputTokens)} ·`}</span>
          <span className={styles.nowrap}>{`${t('usage.tokens.output')} ${formatTokens(totals.outputTokens)}${rate !== undefined ? ' ·' : ''}`}</span>
          {rate !== undefined && (
            <span className={lowHit ? styles.nowrapWarn : styles.nowrap}>
              {t('usage.kpi.cacheHit', { p: formatPct(rate * 100) })}
            </span>
          )}
        </div>
      </div>
    </>
  )
}

function BreakdownEmpty(props: { listPart?: boolean }): ReactNode {
  return (
    <div className={styles.breakdownList} {...(props.listPart ? { 'data-dsh-part': 'provider-list' } : {})}>
      <div className={styles.emptyRow}>{t('usage.chart.empty')}</div>
    </div>
  )
}

export function ProvidersBreakdown(props: {
  providers: UsageProviderSummary[]
  allProviders: ProviderSnapshotView[]
  currentProvider?: string
  grandTotal: number
  hasUsage: boolean
  sort: BreakdownSort
  onSortChange: (sort: BreakdownSort) => void
  display?: SpendDisplay
}): ReactNode {
  const { providers, allProviders, currentProvider, hasUsage, sort, onSortChange, display } = props
  const grandTotal = providers.reduce((sum, row) => sum + totalTokens(row.totals), 0)
  const [open, setOpen] = useState(true)
  const [showAll, setShowAll] = useState(false)
  const sorted = sortProvidersForBreakdown(providers, sort)
  const leading = sorted.slice(0, PROVIDER_CAP)
  const extraCurrent = currentProvider !== undefined && !leading.some((row) => row.provider === currentProvider)
    ? sorted.find((row) => row.provider === currentProvider)
    : undefined
  const compact = extraCurrent === undefined ? leading : [...leading, extraCurrent]
  const visible = showAll ? sorted : compact
  const hasHidden = compact.length < sorted.length

  return (
    <section className={styles.breakdownSection} aria-label={t('usage.breakdown.providers')}>
      <div className={styles.sectionBar}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <button type="button" className={styles.sectionToggle} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
            <Chevron open={open} />
            <span className={styles.sectionLabel}>{t('usage.breakdown.providers')}</span>
          </button>
          <HelpHint content={t('usage.footer.scopeNote')} label={`? ${t('usage.breakdown.providers')}`} />
        </span>
        <BreakdownSortSelect sort={sort} onChange={onSortChange} />
      </div>
      {open && (!hasUsage || sorted.length === 0
        ? <BreakdownEmpty listPart />
        : (
          <>
            <div className={styles.breakdownList} data-dsh-part="provider-list">
              {visible.map((row) => {
                const name = friendlyProviderName(row.provider, allProviders)
                const isCurrent = currentProvider === row.provider
                return (
                  <div key={row.provider} className={styles.breakdownRow} data-dsh-part="provider-row" data-provider={row.provider} data-dsh-layout="breakdown-provider">
                    <div className={styles.breakdownWho}>
                      <div className={styles.breakdownTitle}>
                        <span className={styles.ellipsis} title={name}>{name}</span>
                        {isCurrent && <span className={styles.currentBadge}>{t('usage.current')}</span>}
                      </div>
                      <div className={styles.breakdownSub}>
                        <span className={styles.nowrap}>{t('usage.calls', { n: formatCount(row.totals.calls) }) + (grandTotal > 0 ? ' ·' : '')}</span>
                        {grandTotal > 0 && <span className={styles.nowrap}>{t('usage.breakdown.share', { p: formatPct((totalTokens(row.totals) / grandTotal) * 100) })}</span>}
                      </div>
                    </div>
                    <ShareNumbers totals={row.totals} grandTotal={grandTotal} display={display} current={isCurrent} />
                  </div>
                )
              })}
            </div>
            {hasHidden && (
              <div className={styles.expandFooter}>
                <button type="button" className={styles.textBtn} aria-expanded={showAll} onClick={() => setShowAll((value) => !value)}>
                  {showAll ? t('settings.collapse') : t('usage.trend.showAll', { n: sorted.length })}
                </button>
              </div>
            )}
          </>
        ))}
    </section>
  )
}


export function ModelsBreakdown(props: {
  providers: UsageProviderSummary[]
  allProviders: ProviderSnapshotView[]
  grandTotal: number
  hasUsage: boolean
  sort: BreakdownSort
  onSortChange: (sort: BreakdownSort) => void
  display?: SpendDisplay
}): ReactNode {
  const { providers, allProviders, hasUsage, sort, onSortChange, display } = props
  const grandTotal = providers.reduce((sum, row) => sum + totalTokens(row.totals), 0)
  const [open, setOpen] = useState(true)
  const [showAll, setShowAll] = useState(false)
  const models = collectModelBreakdown(providers, sort)
  const visible = showAll ? models : models.slice(0, MODEL_CAP)

  return (
    <section className={styles.breakdownSection} aria-label={t('usage.breakdown.models')}>
      <div className={styles.sectionBar}>
        <button type="button" className={styles.sectionToggle} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          <Chevron open={open} />
          <span className={styles.sectionLabel}>{t('usage.breakdown.models')}</span>
        </button>
        <BreakdownSortSelect sort={sort} onChange={onSortChange} />
      </div>
      {open && (!hasUsage || models.length === 0
        ? <BreakdownEmpty />
        : (
          <>
            <div className={styles.breakdownList}>
              {visible.map((row) => {
                const names = row.providerIds.map((id) => friendlyProviderName(id, allProviders))
                const sourceText = names.slice(0, 2).join(' / ') + (names.length > 2 ? ` +${names.length - 2}` : '')
                return (
                  <div key={row.model} className={styles.breakdownRow} data-model={row.model} data-dsh-layout="breakdown-model">
                    <div className={styles.breakdownWho}>
                      <div className={styles.breakdownTitle}>
                        <span className={styles.modelName} title={row.model}>{row.model}</span>
                      </div>
                      <div className={styles.breakdownSub} title={names.join(' / ')}>
                        <span className={styles.ellipsis}>{sourceText + ' ·'}</span>
                        <span className={styles.nowrap}>{t('usage.calls', { n: formatCount(row.totals.calls) })}</span>
                      </div>
                    </div>
                    <ShareNumbers totals={row.totals} grandTotal={grandTotal} display={display} />
                  </div>
                )
              })}
            </div>
            {models.length > MODEL_CAP && (
              <div className={styles.expandFooter}>
                <button type="button" className={styles.textBtn} aria-expanded={showAll} onClick={() => setShowAll((value) => !value)}>
                  {showAll ? t('settings.collapse') : t('usage.breakdown.showAllModels', { n: models.length })}
                </button>
              </div>
            )}
          </>
        ))}
    </section>
  )
}
